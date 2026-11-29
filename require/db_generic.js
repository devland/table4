const utils = require('./utils.js');
const pay = require('./payment');
module.exports = {
  processOrderStatus: async function (flow, entry, user_id) {
    entry.notes ??= {};
    await module.exports.startPayment.apply(this, [flow, entry]);
    await module.exports.startRefund.apply(this, [flow, entry]);
    module.exports.updateStock.apply(this, [flow, entry]);
    module.exports.addOrderHistoryEntry.apply(this, [{
      order_id: entry.order.id,
      user_id: user_id,
      status: entry.order.status,
      notes: JSON.stringify(entry.notes)
    }]);
    module.exports.runOrderTriggers.apply(this, [flow, entry]);
  },
  runOrderTriggers: function (flow, entry) {
    const list = flow.stages[entry.order.status].triggers;
    if (!list) {
      return;
    }
    for (let item of list) {
      if (flow.triggers[item]) {
        flow.triggers[item].apply(this, [entry]);
      }
    }
  },
  startPayment: async function (flow, entry) {
    const stage = flow.stages[entry.order.status];
    if (!stage.payment) {
      return;
    }
    const paymentStatus = module.exports.getFlowStatusFromFlag(flow, 'payment');
    if (module.exports.getOrderHistoryEntry.apply(this, [entry.order.id, paymentStatus])) {
      return;
    }
    const toPay = {
      table4_id: entry.order.id,
      currency: entry.order.currency,
      items: []
    }
    for (let item of entry.order_items) {
      toPay.items.push({
        name: item.name,
        unit_price: item.unit_price,
        quantity: item.quantity
      });
    }
    entry.notes = await pay.createPayment(toPay);
  },
  startRefund: async function (flow, entry) {
    const stage = flow.stages[entry.order.status];
    if (!stage.refund) {
      return;
    }
    const refundStatus = module.exports.getFlowStatusFromFlag(flow, 'refund');
    if (module.exports.getOrderHistoryEntry.apply(this, [entry.order.id, refundStatus])) {
      return;
    }
    const paidStatus = module.exports.getFlowStatusFromFlag(flow, 'paid');
    const paid = module.exports.getOrderHistoryEntry.apply(this, [entry.order.id, paidStatus]);
    if (!paid) {
      throw `missing_paid_history_entry@order=${entry.order.id},status=${entry.order.status}`;
    }
    const notes = JSON.parse(paid.notes);
    entry.notes = await pay.createRefund(notes);
  },
  checkOrderMoveToStatus: function (flow, order, newStatus, authorType) {
    const stage = flow.stages[order.status];
    const target = stage.canMoveTo[newStatus];
    if (!target || !target.access.includes(authorType)) {
      throw `order_cannot_move_to_status@order_id=${order.id},oldStatus=${order.status},newStatus=${newStatus}`;
    }
    return true;
  },
  addOrderHistoryEntry: function (data) {
    data.created_at = new Date().toISOString();
    return this.db.prepare('insert into order_history (order_id, user_id, status, notes, created_at) values (:order_id, :user_id, :status, :notes, :created_at)').run(data);
  },
  getOrderHistoryEntry: function (order_id, status) {
    return this.db.prepare('select * from order_history where order_id = :order_id and status = :status').get({ order_id, status });
  },
  getFlowStatusFromFlag: (flow, flag) => {
    for (let key in flow.stages) {
      const stage = flow.stages[key];
      if (stage[flag]) {
        return key;
      }
    }
    return undefined;
  },
  updateStock: function (flow, entry) {
    const stage = flow.stages[entry.order.status];
    if (stage.decrementStock && stage.incrementStock) {
      throw `both_increment_and_decrement_stock_not_allowed@stage=${entry.order.status}`;
    }
    let sql;
    if (stage.decrementStock) {
      sql = this.db.prepare('update products set stock = stock - :quantity where id = :id');
    }
    if (stage.incrementStock) {
      sql = this.db.prepare('update products set stock = stock + :quantity where id = :id');
    }
    if (!sql) {
      return;
    }
    for (let item of entry.order_items) {
      sql.run({
        id: item.product_id,
        quantity: item.quantity
      });
    }
  },
  getFlag: function(key, entry) {
    if (!entry.product_flags[key]) {
      return undefined;
    }
    if (entry.product_flags[key].length > 1) {
      throw `multiple_values_for_flag_${key}@product_id=${entry.id}`;
    }
    return entry.product_flags[key][0].value;
  },
  getActiveQuantity: function (entry, parent) {
    let active_quantity = 0;
    const mapFlags = (flags) => {
      const map = {};
      for (let key in flags) {
        map[key] = flags[key].map(item => item.value);
      }
      return map;
    }
    const entryFlags = mapFlags(entry.product_flags);
    const parentFlags = mapFlags(parent.product_flags);
    const presentParentTypes = utils.arrayIncludesSome(parentFlags.type, entryFlags.parent_type);
    for (let ppt in presentParentTypes.included) {
      const activeQuantityFlag = `active_quantity@parent_type=${ppt}`;
      if (entryFlags[activeQuantityFlag]) {
        active_quantity += entryFlags[activeQuantityFlag][0];
      }
    }
    return active_quantity;
  },
  find: function (options, data) {
    if (!options.canOrderBy.includes(data.orderBy)) {
      throw 'wrong_orderBy';
    }
    if (!['asc', 'desc'].includes(data.orderWay)) {
      throw 'wrong_orderWay';
    }
    let clauses = '';
    let params = {};
    const logicOperators = ['and', 'or'];
    const comparisonOperators = ['=', '<>', '<', '>', '<=', '>=', 'like', 'in'];
    let index = 0;
    for (let item of data.where) {
      if (!logicOperators.includes(item.logicOperator)) {
        throw 'wrong_group_logic_operator';
      }
      let groupClauses = '';
      for (let clause of item.clauses) {
        if (!logicOperators.includes(clause.logicOperator)) {
          throw 'wrong_clause_logic_operator';
        }
        if (!comparisonOperators.includes(clause.operator)) {
          throw 'wrong_comparison_operator';
        }
        if (!options.tables.includes(clause.type)) {
          throw 'wrong_table';
        }
        let name = `var_${index}`;
        let column = '';
        column = `"${utils.clean(clause.type)}".`;
        column += `"${utils.clean(clause.key)}"`;
        if (clause.number) {
          column = `cast(${column} as numeric)`;
        }
        if (clause.operator == 'in') {
          if (!Array.isArray(clause.value)) {
            throw 'in_clause_value_not_array';
          }
          const inValues = [];
          for (let valueItem of clause.value) {
            name = `var_${index}`; 
            inValues.push(`:${name}`);
            params[name] = valueItem;
            index++;
          }
          groupClauses += `${groupClauses ? ` ${clause.logicOperator} ` : ''}${column} ${clause.operator} (${inValues.join(', ')})`;
        }
        else {
          groupClauses += `${groupClauses ? ` ${clause.logicOperator} ` : ''}${column} ${clause.operator} :${name}`;
          params[name] = clause.value;
          index++;
        }
      }
      const groupStart = item.groupStart ? '( ' : '';
      const groupEnd = item.groupEnd ? ' )' : '';
      clauses += `\n${groupStart}${clauses ? ` ${item.logicOperator} ` : ''}( ${groupClauses} )${groupEnd}`;
    }
    const joinList = [];
    for (let item of options.foreignKeys) {
      joinList.push(`left join ${item.split('.')[0]} on ${options.groupBy} = ${item}`);
    }
    const query = `select ${options.select} from ${options.tables[0]}` +
    `\n${joinList.join('\n')}` +
    `\n${clauses ? `where ${clauses}` : ''}` +
    `\ngroup by ${options.groupBy}` +
    `\norder by ${data.orderBy} ${data.orderWay}`;
    const totalQuery = `select count(*) as total from (${query})`;
    const total = this.db.prepare(totalQuery).get(params).total;
    let products = this.db.prepare(`${query} limit :limit offset :offset`).all({
      ...params,
      limit: data.limit,
      offset: data.offset
    });
    return { list: products, total };
  },
  /*
   * pkColumns - array of primary key columns
   * toSetColumns - array of columns which will be set apart from the pkColumns
   * options:
   *   skipBegin - if true does not start transaction
   */
  update: function (table, pkColumns, toSetColumns, data, options = {}) {
    try {
      if (!options.skipBegin) {
        this.db.exec('begin');
      }
      let selectWhere = [];
      let selectParams = {}
      const allColumns = pkColumns.concat(toSetColumns);
      let index = 0;
      const output = {
        inserted: 0,
        updated: 0,
        removed: 0
      }
      const computeClause = (columns, prefix = '', separator, optionals = {}) => {
        let clauses = [];
        const params = [];
        for (let column of columns) {
          const columnEquals = optionals.justValues ? '' : `${column} = `;
          clauses.push(`${columnEquals}:${prefix != '' ? prefix + '_' : ''}${column}`);
        }
        if (optionals.noBrackets) {
          return clauses.join(separator);
        }
        else {
          return `(${clauses.join(separator)})`;
        }
      }
      const computeParams = (columns, data, prefix = '') => {
        const params = {}
        for (let column of columns) {
          params[`${prefix != '' ? prefix + '_' : ''}${column}`] = data[column] ?? null;
        }
        return params;
      }
      const hasKeys = (input, list) => {
        let has = true;
        for (let key of list) {
          if (typeof input[key] == 'undefined') {
            has = false;
            break;
          }
        }
        return has;
      }
      for (let item of data) {
        if (!hasKeys(item, pkColumns)) {
          continue;
        }
        selectWhere.push(computeClause(pkColumns, index, ' and '));
        selectParams = { ...selectParams, ...computeParams(pkColumns, item, index) };
        index++;
      }
      let existing = [];
      if (selectWhere.length) {
        existing = this.db.prepare(`select * from ${table} where ${selectWhere.join(' or ')}`).all(selectParams);
      }
      const insert = [];
      let insertParams = {}
      const update = [];
      const remove = [];
      let removeParams = {}
      index = 0;
      for (let item of data) {
        let exists = false;
        for (let entry of existing) {
          let matchingCols = 0;
          for (let column of pkColumns) {
            if (item[column] == entry[column]) {
              matchingCols++;
            }
          }
          if (pkColumns.length == matchingCols) {
            exists = true;
            continue;
          }
        }
        if (exists) {
          if (item.remove) {
            delete item.remove;
            remove.push(computeClause(pkColumns, index, ' and '));
            removeParams = { ...removeParams, ...computeParams(pkColumns, item, index) };
            output.removed++;
          }
          else {
            delete item.remove;
            const updateSet = computeClause(toSetColumns, '', ', ', { noBrackets: true });
            const updateWhere = computeClause(pkColumns, '', ' and ');
            update.push({
              query: `update ${table} set ${updateSet} where ${updateWhere}`,
              params: computeParams(allColumns, item)
            });
            output.updated++;
          }
        }
        else if (!item.remove) {
          delete item.remove;
          insert.push(computeClause(allColumns, index, ', ', { justValues: true }));
          insertParams = { ...insertParams, ...computeParams(allColumns, item, index) };
          output.inserted++;
        }
        index++;
      }
      if (insert.length) {
        this.db.prepare(`insert into ${table} (${allColumns.join(', ')}) values ${insert.join(', ')}`).run(insertParams);
      }
      if (update.length) {
        for (let item of update) {
          this.db.prepare(item.query).run(item.params);
        }
      }
      if (remove.length) {
        this.db.prepare(`delete from ${table} where ${remove.join(' or ')}`).run(removeParams);
      }
      if (!options.skipBegin) {
        this.db.exec('commit');
      }
      return output;
    }
    catch (error) {
      if (!options.skipBegin) {
        module.exports.rollback(this.db);
      }
      throw error;
    }
  },
  getProductsExtra: function (entries) {
    let ids = [];
    const map = {};
    for (let i = 0; i < entries.length; i++) {
      entries[i].product_flags = {};
      entries[i].tags = {};
      entries[i].prices = {};
      entries[i].files = {};
      ids.push(entries[i].id);
      map[entries[i].id] = i;
    }
    ids = ids.join(', ');
    const product_flags = this.db.prepare(`select * from product_flags where product_id in (${ids}) order by product_id asc`).all();
    for (let item of product_flags) {
      entries[map[item.product_id]].product_flags[item.key] ??= [];
      item.value = utils.parseNumber(item.value);
      entries[map[item.product_id]].product_flags[item.key].push({
        id: item.id,
        value: item.value
      });
    }
    const tags = this.db.prepare(`select * from tags where for_table = 'products' and for_id in (${ids}) order by for_id asc`).all();
    for (let item of tags) {
      entries[map[item.for_id]].tags[item.key] ??= [];
      item.value = utils.parseNumber(item.value);
      entries[map[item.for_id]].tags[item.key].push({
        id: item.id,
        language: item.language,
        value: item.value
      });
    }
    const prices = this.db.prepare(`select * from prices where product_id in (${ids}) order by product_id asc`).all();
    for (let item of prices) {
      entries[map[item.product_id]].prices[item.currency] = utils.parseNumber(item.value);
    }
    const files = this.db.prepare(`select * from files where for_table = 'products' and for_id in (${ids}) order by for_id, type, place asc`).all();
    for (let item of files) {
      entries[map[item.for_id]].files[item.type] ??= [];
      entries[map[item.for_id]].files[item.type].push(item);
    }
    return entries;
  },
  getOrdersExtra: function (entries) {
    let ids = [];
    const map = {};
    for (let i = 0; i < entries.length; i++) {
      entries[i].order_items = [];
      entries[i].order_history = [];
      ids.push(entries[i].id);
      map[entries[i].id] = i;
    }
    ids = ids.join(', ');
    const order_items = this.db.prepare(`select * from order_items where order_id in (${ids}) order by order_id asc`).all();
    for (let item of order_items) {
      entries[map[item.order_id]].order_items.push(item);
    }
    const order_history = this.db.prepare(`select * from order_history where order_id in (${ids}) order by order_id asc, created_at desc`).all();
    for (let item of order_history) {
      entries[map[item.order_id]].order_history.push(item);
    }
    return entries;
  },
  rollback: (db) => {
    if (db && db.isOpen && db.isTransaction) {
      db.exec('rollback');
      db.close();
    }
  }
}

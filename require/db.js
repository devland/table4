module.exports = function (options) {
  const { DatabaseSync } = require('node:sqlite');
  const path = require('path');
  const fs = require('fs');
  const utils = require('./utils.js');
  const generic = require('./db_generic.js');
  const pay = require('./payment');
  const config = options.config;
  const self = this;
  this.tokens = {
    getFirst: function (data) {
      return this.db.prepare('select * from tokens where token = :token').get(data);
    },
    add: function (data, duration) {
      const query = this.db.prepare('insert into tokens (token, user_id, expires_at) values (:token, :user_id, :expires_at) returning *');
      const expires_at = new Date();
      expires_at.setTime(expires_at.getTime() + duration);
      return query.get({
        ...data,
        expires_at: expires_at.toISOString()
      });
    },
    clean: function (user_id) {
      const query = this.db.prepare('delete from tokens where expires_at < :maxTime or user_id = :user_id');
      return query.run({
        user_id,
        maxTime: new Date().toISOString()
      });
    }
  }
  this.reset_codes = {
    get: function (data) {
      return this.db.prepare('select * from reset_codes where code = :code and type = :type').get(data);
    },
    add: function (data, duration) {
      const query = this.db.prepare('insert into reset_codes (code, user_id, type, data, expires_at) values (:code, :user_id, :type, :data, :expires_at)');
      const expires_at = new Date();
      expires_at.setTime(expires_at.getTime() + duration);
      return query.run({
        ...data,
        expires_at: expires_at.toISOString()
      });
    },
    clean: function (user_id) {
      const query = this.db.prepare('delete from reset_codes where expires_at < :maxTime or user_id = :user_id');
      return query.run({
        user_id,
        maxTime: new Date().toISOString()
      });
    }
  }
  this.users = {
    getFirst: function (data) {
      let fields = utils.cleanKeys(data);
      return this.db.prepare(`select id, email, password, type, created_at from users where ${fields.join(' and ')}`).get(data);
    },
    get: function (data, limit = 10, offset = 0) {
      let fields = utils.cleanKeys(data);
      const total = this.db.prepare(`select count(id) as total from users where ${fields.join(' and ')}`).get(data);
      const list = this.db.prepare(`select id, email, type, created_at from users where ${fields.join(' and ')} limit :limit offset :offset`).all({ ...data, limit, offset });
      return { list, ...total };
    },
    set: function (data, toSet) {
      let fields = utils.cleanKeys(data);
      return this.db.prepare(`update users set ${fields.join(', ')} where id = :id`).run(data);
    },
    setPassword: function (data) {
      return this.db.prepare('update users set password = :password where id = :id').run(data);
    },
    add: function (data) {
      data.created_at = new Date().toISOString();
      return this.db.prepare('insert into users (email, password, type, created_at) values (:email, :password, :type, :created_at)').run(data);
    },
    remove: function (data) {
      // to do; all user associated data has to be removed...
    }
  }
  this.tagKeys = {
    get: function () {
      return this.db.prepare('select * from tag_keys').all();
    },
    update: function (data) {
      return generic.update.apply(this, ['tag_keys', ['key'], ['active'], data]);
    }
  }
  this.tags = {
    get: function (data) {
      let fields = utils.cleanKeys(data);
      return this.db.prepare(`select * from tags where ${fields.join(' and ')}`).all(data);
    },
    update: function (data) {
      return generic.update.apply(this, ['tags', ['id'], ['for_table', 'for_id', 'key', 'language', 'value'], data]);
    }
  }
  this.product_flags = {
    get: function (data) {
      let fields = utils.cleanKeys(data);
      const flags = this.db.prepare(`select * from product_flags where ${fields.join(' and ')}`).all(data);
      for (let item of flags) {
        item.value = utils.parseNumber(item.value);
      }
      return flags;
    },
    update: function (data) {
      return generic.update.apply(this, ['product_flags', ['id'], ['product_id', 'key', 'value'], data, { skipBegin: true }]);
    }
  }
  this.products = {
    getByIds: function (data, options = {}) {
      if (!data.ids || !data.ids.length) {
        return { list: [], total: 0};
      }
      let where = '';
      for (let i = 0; i < data.ids.length; i++) {
        data.ids[i] = utils.clean(data.ids[i]);
      }
      where = ` where id in (${data.ids.join(', ')}) `;
      const total = data.ids.length;
      delete data.ids;
      let limitOffset = '';
      if (typeof data.limit != 'undefined' && typeof data.offset != 'undefined') {
        limitOffset = ' limit :limit offset :offset';
      }
      let products = this.db.prepare(`select * from products${where} order by id asc${limitOffset}`).all(data);
      products = generic.getProductsExtra.apply(this, [products]);
      if (options.getComponents) {
        products = self.products.getComponents.apply(this, [products]);
      }
      return { list: products, total }
    },
    find: function (data, options = {}) {
      const params = {
        canOrderBy: ['products.id', 'product_flags.value', 'tags.value', 'prices.value'],
        tables: ['products', 'product_flags', 'tags', 'prices'],
        select: 'products.id, products.stock',
        foreignKeys: ['tags.for_id', 'product_flags.product_id', 'prices.product_id'],
        groupBy: 'products.id'
      }
      const result = generic.find.apply(this, [params, data]);
      result.list = generic.getProductsExtra.apply(this, [result.list]);
      if (options.getComponents) {
        result.list = self.products.getComponents.apply(this, [result.list]);
      }
      return result;
    },
    getComponents: function (entries) {
      let types = [];
      for (let i = 0; i < entries.length; i++) {
        if (!entries[i].product_flags.type) {
          continue;
        }
        types = types.concat(entries[i].product_flags.type.map(item => `'${item.value}'`));
        const products = this.db.prepare(`select products.id from products
        left join tags on products.id = tags.for_id
        left join product_flags on products.id = product_flags.product_id
        left join prices on products.id = prices.product_id
        where "product_flags"."key" = 'parent_type' and "product_flags"."value" in (${types.join(', ')})
        group by products.id
        order by products.id asc`).all();
        const ids = products.map(item => item.id);
        entries[i].components = self.products.getByIds.apply(this, [{ ids }]).list;
        for (let j = 0; j < entries[i].components.length; j++) {
          entries[i].components[j].active_quantity = generic.getActiveQuantity(entries[i].components[j], entries[i]);
        }
      }
      return entries;
    },
    update: function (data) {
      try {
        this.db.exec('begin');
        const ids = data.map(item => item.id);
        const entries = self.products.getByIds.apply(this, [{ ids }]).list;
        const map = {};
        for (let item of entries) {
          map[item.id] = item;
        }
        for (let item of data) {
          if (utils.fractionalCount(item.stock) && generic.getFlag('allow_fractional_quantity', map[item.id]) != 'yes') {
            throw `fractional_quantity_not_allowed@product_id=${item.id}`;
          }
        }
        const result = generic.update.apply(this, ['products', ['id'], ['stock'], data, {
          skipBegin: true
        }]);
        this.db.exec('commit');
        return result;
      }
      catch (error) {
        generic.rollback(this.db);
        throw error;
      }
    }
  }
  this.currencies = {
    get: function () {
      return this.db.prepare('select * from currencies').all();
    },
    update: function (data) {
      return generic.update.apply(this, ['currencies', ['code'], ['active'], data]);
    }
  }
  this.prices = {
    get: function (data) {
      let fields = utils.cleanKeys(data);
      return this.db.prepare(`select * from prices where ${fields.join(' and ')}`).all(data);
    },
    update: function (data) {
      return generic.update.apply(this, ['prices', ['product_id', 'currency'], ['value'], data]);
    }
  }
  this.order_history = {
    get: function (data) {
      let fields = utils.cleanKeys(data);
      return this.db.prepare(`select * from order_history where ${fields.join(' and ')}`).all(data);
    }
  }
  this.orders = {
    get: function (data, limit = 10, offset = 0) {
      let fields = utils.cleanKeys(data);
      const total = this.db.prepare(`select count(*) as total from orders where ${fields.join(' and ')}`).get(data);
      let list = this.db.prepare(`select * from orders where ${fields.join(' and ')} limit :limit offset :offset`).all({ ...data, limit, offset });
      list = generic.getOrdersExtra.apply(this, [list]);
      return { list, ...total };
    },
    find: function (data) {
      const options = {
        canOrderBy: ['orders.id', 'orders.total', 'orders.created_at', 'prices.value'],
        tables: ['orders', 'order_items'],
        select: 'orders.id, orders.flow, orders.user_id, orders.uuid, orders.currency, orders.total, orders.status, orders.notes, orders.created_at',
        foreignKeys: ['order_items.order_id'],
        groupBy: 'orders.id'
      }
      const result = generic.find.apply(this, [options, data]);
      result.list = generic.getOrdersExtra.apply(this, [result.list]);
      return result;
    },
    updateStatus: async function (data, extra = {}) {
      try {
        this.db.exec('begin');
        const getOrder = () => {
          return self.orders.get.apply(this, [{
            uuid: data.uuid,
            key: data.key
          }]).list?.[0];
        }
        let order = getOrder();
        if (!order) {
          throw 'no_such_order';
        }
        const flow = options.flows[order.flow];
        generic.checkOrderMoveToStatus(flow, order, data.status, data.user_type);
        data.created_at = new Date().toISOString();
        this.db.prepare('update orders set status = :status where id = :order_id').run({
          status: data.status,
          order_id: order.id
        });
        order.status = data.status;
        const entry = { ...extra };
        entry.order_items = order.order_items;
        delete order.order_items;
        entry.order = order;
        await generic.processOrderStatus.apply(this, [flow, entry, data.user_id]);
        order = getOrder();
        this.db.exec('commit');
        return order;
      }
      catch (error) {
        generic.rollback(this.db);
        throw error;
      }
    },
    checkPayment: async function (data) {
      const updateStatus = async (newStatus, notes) => {
        return await self.orders.updateStatus.apply(this, [{
          user_id: data.user_id,
          user_type: config.users.system,
          uuid: data.uuid,
          key: data.key,
          status: newStatus
        }, { notes }]);
      }
      const order = self.orders.get.apply(this, [{
        uuid: data.uuid,
        key: data.key
      }]).list?.[0];
      if (!order) {
        throw 'no_such_order';
      }
      const flow = options.flows[order.flow];
      const stage = flow.stages[order.status];
      if (!stage.payment && !stage.refund) {
        throw 'order_not_pending_payment_or_refund';
      }
      if (stage.payment) {
        const paidStatus = generic.getFlowStatusFromFlag(flow, 'paid');
        const paid = generic.getOrderHistoryEntry.apply(this, [order.id, paidStatus]);
        if (paid) {
          const notes = JSON.parse(paid.notes);
          return notes;
        }
        const paymentStatus = generic.getFlowStatusFromFlag(flow, 'payment');
        const payment = generic.getOrderHistoryEntry.apply(this, [order.id, paymentStatus]);
        const notes = JSON.parse(payment.notes);
        const result = await pay.getPayment(notes);
        if (result.paid) {
          await updateStatus(paidStatus, result);
        }
        else if (result.failed) {
          const paymentFailedStatus = generic.getFlowStatusFromFlag(flow, 'payment_failed');
          await updateStatus(paymentFailedStatus, result);
        }
        return result;
      }
      if (stage.refund) {
        const refundedStatus = generic.getFlowStatusFromFlag(flow, 'refunded');
        const refunded = generic.getOrderHistoryEntry.apply(this, [order.id, refundedStatus]);
        if (refunded) {
          const notes = JSON.parse(refunded.notes);
          return { refunded: notes.refund.refunded };
        }
        const refundStatus = generic.getFlowStatusFromFlag(flow, 'refund');
        const refund = generic.getOrderHistoryEntry.apply(this, [order.id, refundStatus]);
        const notes = JSON.parse(refund.notes);
        const result = await pay.getRefund(notes);
        if (result.refunded) {
          await updateStatus(refundedStatus, result);
        }
        else if (result.failed) {
          const refundFailedStatus = generic.getFlowStatusFromFlag(flow, 'refund_failed');
          await updateStatus(refundFailedStatus, result);
        }
        return result;
      }
    },
    create: async function (data) {
      try {
        this.db.exec('begin');
        const flow = options.flows[data.flow];
        if (!flow) {
          throw `wrong_flow@flow=${data.flow}`;
        }
        let basket = self.cart.get.apply(this, [data]);
        basket = checkCartItems.apply(this, [basket]);
        basket.cart.flow = data.flow;
        basket.cart.user_id = data.user_id || null;
        basket.cart.status = flow.start;
        basket.cart.notes = data.notes;
        basket.cart.created_at = new Date().toISOString();
        delete basket.cart.updated_at;
        this.db.prepare('insert into orders (flow, user_id, uuid, key, currency, total, status, notes, created_at) values (:flow, :user_id, :uuid, :key, :currency, :total, :status, :notes, :created_at)').run(basket.cart);
        const order = this.db.prepare('select * from orders where uuid = :uuid').get({ uuid: basket.cart.uuid });
        const insertOrderItem = this.db.prepare('insert into order_items (order_id, product_id, parent_id, name, quantity, unit_price, subtotal) values (:order_id, :product_id, :parent_id, :name, :quantity, :unit_price, :subtotal)');
        for (let i = 0; i < basket.list.length; i++) {
          basket.list[i].order_id = order.id;
          delete basket.list[i].uuid;
          insertOrderItem.run(basket.list[i]);
        }
        self.cart.remove.apply(this, [{ uuid: data.uuid, key: data.key }]);
        const order_items = this.db.prepare('select * from order_items where order_id = :order_id').all({ order_id: order.id });
        const orderEntry = { order, order_items };
        await generic.processOrderStatus.apply(this, [flow, orderEntry, basket.cart.user_id]);
        this.db.exec('commit');
        return orderEntry;
      }
      catch (error) {
        generic.rollback(this.db);
        throw error;
      }
    }
  }
  this.carts = {
    get: function (data) {
      const cart = this.db.prepare('select * from carts where uuid = :uuid').get({ uuid: data.uuid });
      if (!cart || cart.key != data.key) {
        throw 'wrong_uuid_key';
      }
      const list = this.db.prepare('select * from cart_items where uuid = :uuid').all({ uuid: data.uuid });
      return { cart, list }
    },
    update: function (data) {
      try {
        this.db.exec('begin');
        if (data?.key.length < 36) {
          throw 'short_key';
        }
        let uuid;
        for (let i = 0; i < data.list.length; i++) {
          if (!data.list[i].uuid) {
            throw 'uuid_missing';
          }
          uuid ??= data.list[i].uuid;
          if (data.list[i].uuid != uuid) {
            throw 'different_uuids';
          }
        }
        let cart = this.db.prepare('select * from carts where uuid = :uuid').get({ uuid });
        if (!cart) {
          if (uuid.length < 36) {
            throw 'short_uuid';
          }
          this.db.prepare('insert into carts (uuid, key, currency, updated_at) values (:uuid, :key, :currency, :updated_at)').run({
            uuid,
            key: data.key,
            currency: data.currency,
            updated_at: new Date().toISOString()
          });
          cart = this.db.prepare('select * from carts where uuid = :uuid').get({ uuid });
        }
        if (cart.key != data.key) {
          throw 'wrong_uuid_key';
        }
        this.db.prepare('update carts set currency = :currency, updated_at = :updated_at where uuid = :uuid').run({
          uuid,
          currency: data.currency,
          updated_at: new Date().toISOString()
        });
        const result = generic.update.apply(this, ['cart_items', ['uuid', 'product_id'], ['parent_id', 'name', 'quantity'], data.list, {
          skipBegin: true
        }]);
        this.db.exec('commit');
        return result;
      }
      catch (error) {
        generic.rollback(this.db);
        throw error;
      }
    },
    checkCartItems: function (data) {
      let basket = self.cart.get.apply(this, [data]);
      return checkCartItems.apply(this, [basket]);
    },
    remove: function (data) {
      const uuid = data.uuid;
      const cart = this.db.prepare('select * from carts where uuid = :uuid').get({ uuid });
      if (cart && cart.key != data.key) {
        console.log(cart, data);
        throw 'wrong_uuid_key';
      }
      this.db.prepare('delete from cart_items where uuid = :uuid; delete from carts where uuid = :uuid').run({ uuid });
      return this.db.prepare('delete from carts where uuid = :uuid').run({ uuid });
    },
    clean: function (maxDuration) {
      let maxTime = new Date();
      maxTime.setTime(maxTime.getTime() - maxDuration);
      maxTime = maxTime.toISOString();
      this.db.prepare('delete from cart_items where uuid in (select uuid from carts where updated_at < :maxTime)').run({ maxTime });
      return this.db.prepare('delete from carts where updated_at < :maxTime').run({ maxTime });
    }
  }
  this.files = {
    get: function (data) {
      const result = this.db.prepare('select * from files where for_table = :for_table and for_id = :for_id and type = :type order by place asc').all(data);
      for (let item of result) {
        item.path = uploadedFilePath(entry)(item);
      }
      return result;
    },
    set: function (data) {
      try {
        this.db.exec('begin');
        data.entry.created_at = new Date().toISOString();
        const binary = atob(data.binary);
        data.entry.size = binary.length;
        let oldEntry;
        let result;
        if (data.entry.id) {
          oldEntry = this.db.prepare('select * from files where id = :id').get({ id: data.entry.id });
          if (data.entry.remove) {
            result = this.db.prepare('delete from files where id = :id returning *').get({ id: data.entry.id });
          }
          else {
            delete data.entry.remove;
            result = this.db.prepare('update files set for_table = :for_table, for_id = :for_id, type = :type, place = :place, name = :name, mime = :mime, size = :size, created_at = :created_at where id = :id returning *').get(data.entry);
          }
        }
        else {
          delete data.entry.remove;
          result = this.db.prepare('insert into files (for_table, for_id, type, place, name, mime, size, created_at) values (:for_table, :for_id, :type, :place, :name, :mime, :size, :created_at) returning *').get(data.entry);
        }
        if (!result) {
          throw 'no_such_file';
        }
        const filePath = uploadedFilePath(result);
        if (oldEntry) {
          deleteFile(path.join(config.base, uploadedFilePath(oldEntry).file));
        }
        if (!data.entry.remove) {
          result.path = filePath.file;
          fs.mkdirSync(path.join(config.base, filePath.dir), { recursive: true });
          fs.appendFileSync(path.join(config.base, result.path), binary);
        }
        this.db.exec('commit');
        return result;
      }
      catch (error) {
        generic.rollback(this.db);
        throw error;
      }
    }
  }
  const deleteFile = (filePath) => {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }
  const uploadedFilePath = (entry) => {
    const dir = `uploads/${entry.for_table}/${entry.type}`;
    return {
      dir,
      file: `${dir}/${entry.id}_${entry.name}`
    }
  }
  const checkCartItems = function (basket) {
    const ids = [];
    for (let item of basket.list) {
      ids.push(item.product_id);
    }
    const products = self.products.getByIds.apply(this, [{ ids }]).list;
    const map = {};
    for (let item of products) {
      map[item.id] = item;
    }
    let total = 0;
    for (let item of basket.list) {
      const id = item.product_id;
      const pid = item.parent_id;
      if (!map[id]) {
        throw `missing_product_entry@product_id=${id}`;
      }
      if (typeof map[id].prices[basket.cart.currency] == 'undefined') {
        throw `missing_price@product_id=${id},currency=${basket.cart.currency}`;
      }
      item.unit_price = map[id].prices[basket.cart.currency];
      item.subtotal = 0;
      if (pid) {
        if (!map[pid]) {
          throw `missing_parent_entry@product_id=${id},parent_id=${pid}`;
        }
        if (map[pid].product_flags.parent_type) {
          throw `parent_has_parent_type_flag@product_id=${id},parent_id=${pid}`;
        }
        if (!map[pid].product_flags.type) {
          throw `parent_missing_type_flag@product_id=${id},parent_id=${pid}`;
        }
        if (!map[id].product_flags.parent_type) {
          throw `missing_parent_type_flag@product_id=${id},parent_id=${pid}`;
        }
      }
      if (utils.fractionalCount(item.quantity) && generic.getFlag('allow_fractional_quantity', map[id]) != 'yes') {
        throw `fractional_quantity_not_allowed@product_id=${id}`;
      }
      if (map[id].stock >= 0 && item.quantity > map[id].stock) {
        throw `insufficient_stock@product_id=${id}`;
      }
      item.subtotal = utils.parseNumber(utils.multiply(item.unit_price, item.quantity), true);
      total = utils.sum(total, item.subtotal);
    }
    basket.cart.total = total;
    return basket;
  }
  // run each method within its own db instance
  const wrap = (table, method) => {
    const closeDb = () => {
      if (this.db && this.db.isOpen && !this.db.isTransaction) {
        this.db.close();
        delete this.db;
      }
    }
    this.methods ??= {}; // preserve db methods without own db connection
    this.methods[table] ??= {};
    this.methods[table][method] = this[table][method];
    this[table][method] = function () {
      try {
        if (!this.db || !this.db.isOpen) {
          this.db = new DatabaseSync(config.dbPath);
        }
        const result = self.methods[table][method].apply(this, arguments);
        closeDb();
        return result;
      }
      catch (error) {
        closeDb();
        throw error;
      }
    }
  }
  for (let table in this) {
    for (let method in this[table]) {
      wrap(table, method);
    }
  }
}

const crypto = require('crypto');
const fs = require('fs');
const config = require('../config.js');
const passhash = require('./passhash.js');
const access = require('./access.js');
const util = require('util');
const utils = require('../require/utils.js');
const email = require('./email');
this.languages = utils.getLanguages();
this.flows = utils.getFlows();
const db = new (require('./db.js'))({ config, flows: this.flows });
module.exports = {
  'request': (request, response) => {
    const benchmarkStart = performance.now();
    const handleError = (error) => {
      utils.handleRequest(response, error);
      request.destroy();
      const benchmarkTime = (performance.now() - benchmarkStart).toFixed(3);
      let label = 'error';
      if (typeof error == 'string') {
        label = error.split('@')[0];
        error = undefined;
      }
      utils.log(`[${label}] [${response.statusCode}] ${request.url}/${body.method} (${benchmarkTime} ms, ${request.socket.remoteAddress})`, error);
    }
    let data = Buffer.from('');
    let body = {};
    request.on('data', (chunk) => {
      try {
        data = Buffer.concat([data, chunk]);
        if (data.length > config.maxBodySize) {
          throw 'maxBodySize_exceeded';
        }
      }
      catch (error) {
        handleError(error);
      }
    });
    request.on('end', async () => {
      try {
        if (request.headers['table4-body']) {
          body = JSON.parse(request.headers['table4-body']);
          body.input ??= {};
          body.input.binary = data;
        }
        else {
          body = JSON.parse(data);
        }
        const method = body.method;
        if (method == 'request' || !module.exports[method]) {
          throw 'method_not_found';
        }
        request.table4 = { body };
        if (body.token) {
          const token = db.tokens.getFirst({ token: body.token });
          if (!token) {
            throw 'token_not_found';
          }
          token.expires_at = new Date(token.expires_at);
          const user = db.users.getFirst({ id: token.user_id });
          if (!user) {
            throw 'token_user_not_found';
          }
          request.table4.token = token;
          request.table4.user = user;
        }
        const now = new Date();
        if (request.table4.token && request.table4.token.expires_at < now) {
          throw 'token_expired';
        }
        let allowed = access[config.users.everyone];
        if (request.table4.user) {
          allowed = allowed.concat(access[request.table4.user.type]);
        }
        if (!allowed.includes('*') && !allowed.includes(method)) {
          throw 'access_denied';
        }
        await module.exports[method](request, response);
        const benchmarkTime = (performance.now() - benchmarkStart).toFixed(3);
        utils.log(`[${response.statusCode}] ${request.url}/${method} (${benchmarkTime} ms, ${request.socket.remoteAddress})`);
      }
      catch (error) {
        handleError(error);
      }
    });
    request.on('error', (error) => {
      handleError(error);
    });
  },
  'signup': (request, response) => {
    const user = db.users.getFirst({ email: request.table4.body.input.email });
    if (user) {
      throw 'email_taken';
    }
    const hash = passhash.hash(request.table4.body.input.password, Buffer.from(config.secret));
    const result = db.users.add({
      email: request.table4.body.input.email,
      password: hash,
      type: config.users.client
    });
    utils.handleRequest(response, null, result);
  },
  'login': (request, response) => {
    const user = db.users.getFirst({ email: request.table4.body.input.email });
    if (!user) {
      throw 'wrong_email_password';
    }
    const verified = passhash.verify(user.password, request.table4.body.input.password, Buffer.from(config.secret));
    if (!verified) {
      throw 'wrong_email_password';
    }
    db.tokens.clean(user.id);
    const token = crypto.randomUUID();
    const result = db.tokens.add({
      token,
      user_id: user.id
    }, config.tokenDuration);
    if (!result.token) {
      throw new Error(util.inspect(result));
    }
    utils.handleRequest(response, null, { token });
  },
  'changePassword': async (request, response) => {
    const input = request.table4.body.input;
    const user = request.table4.user;
    const verified = passhash.verify(user.password, input.password, Buffer.from(config.secret));
    if (!verified) {
      throw 'wrong_password';
    }
    if (input.newPassword != input.retypedNewPassword) {
      throw 'retyped_mismatch';
    }
    const hash = passhash.hash(input.newPassword, Buffer.from(config.secret));
    const result = db.users.setPassword({
      password: hash,
      id: user.id
    });
    now = new Date();
    await email.send({
      to: user.email,
      subject: `${config.host} - ${lang.passwordChanged}`,
      text: `${lang.passwordChanged} @ ${now.toString()}`
    });
    utils.handleRequest(response, null, result);
  },
  'sendPasswordResetCode': async (request, response) => {
    const input = request.table4.body.input;
    const user = db.users.getFirst({ email: input.email });
    if (user) {
      db.reset_codes.clean(user.id);
      const code = crypto.randomUUID();
      let result = db.reset_codes.add({
        code,
        user_id: user.id,
        type: 'password'
      }, config.tokenDuration);
      if (!result.lastInsertRowid) {
        throw new Error(util.inspect(result));
      }
      const lang = this.languages[input.language] ? this.languages[input.language] : this.languages['en'];
      result = await email.send({
        to: input.email,
        subject: `${config.host} - ${lang.resetPassword}`,
        text: `${lang.resetPasswordCode}: ${code}`
      });
      if (!result.id) {
        throw new Error(util.inspect(result));
      }
    }
    // show done even if there is no user to avoid user sniffing
    utils.handleRequest(response, null, 'done');
  },
  'resetPassword': async (request, response) => {
    const input = request.table4.body.input;
    const resetCode = db.reset_codes.get({
      code: input.resetCode,
      type: 'password'
    });
    if (!resetCode) {
      throw 'reset_code_not_found';
    }
    let now = new Date();
    resetCode.expires_at = new Date(resetCode.expires_at);
    if (resetCode.expires_at < now) {
      throw 'reset_code_expired';
    }
    if (input.newPassword != input.retypedNewPassword) {
      throw 'retyped_mismatch';
    }
    const hash = passhash.hash(input.newPassword, Buffer.from(config.secret));
    let result = db.users.setPassword({
      password: hash,
      id: resetCode.user_id
    });
    db.reset_codes.clean(resetCode.user_id);
    const user = db.users.getFirst({ id: resetCode.user_id });
    const lang = this.languages[input.language] ? this.languages[input.language] : this.languages['en'];
    now = new Date();
    await email.send({
      to: user.email,
      subject: `${config.host} - ${lang.passwordChanged}`,
      text: `${lang.passwordChanged} @ ${now.toString()}`
    });
    utils.handleRequest(response, null, result);
  },
  'sendEmailChangeCode': async (request, response) => {
    const input = request.table4.body.input;
    const user = request.table4.user;
    const verified = passhash.verify(user.password, input.password, Buffer.from(config.secret));
    if (!verified) {
      throw 'wrong_password';
    }
    db.reset_codes.clean(user.id);
    const code = crypto.randomUUID();
    let result = db.reset_codes.add({
      code,
      user_id: user.id,
      type: 'email',
      data: JSON.stringify({ email: input.email })
    }, config.tokenDuration);
    if (!result.lastInsertRowid) {
      throw new Error(util.inspect(result));
    }
    const lang = this.languages[input.language] ? this.languages[input.language] : this.languages['en'];
    result = await email.send({
      to: input.email,
      subject: `${config.host} - ${lang.changeEmail}`,
      text: `${lang.changeEmailCode}: ${code}`
    });
    if (!result.id) {
      throw new Error(util.inspect(result));
    }
    utils.handleRequest(response, null, 'done');
  },
  'changeEmail': async (request, response) => {
    const input = request.table4.body.input;
    const resetCode = db.reset_codes.get({
      code: input.resetCode,
      type: 'email'
    });
    if (!resetCode) {
      throw 'reset_code_not_found';
    }
    let now = new Date();
    resetCode.expires_at = new Date(resetCode.expires_at);
    if (resetCode.expires_at < now) {
      throw 'reset_code_expired';
    }
    resetCode.data = JSON.parse(resetCode.data);
    let result = db.users.set({
      id: resetCode.user_id,
      email: resetCode.data.email
    });
    db.reset_codes.clean(resetCode.user_id);
    const user = db.users.getFirst({ id: resetCode.user_id });
    const lang = this.languages[input.language] ? this.languages[input.language] : this.languages['en'];
    now = new Date();
    await email.send({
      to: user.email,
      subject: `${config.host} - ${lang.emailChanged}`,
      text: `${lang.emailChanged} @ ${now.toString()}`
    });
    utils.handleRequest(response, null, result);
  },
  'getOwnUser': (request, response) => {
    const input = request.table4.body.input;
    if (request.table4.user.id != input.user_id) {
      throw 'access_denied';
    }
    const result = db.users.getFirst({
      id: input.id
    });
    delete result.password;
    utils.handleRequest(response, null, result);
  },
  'getUsers': (request, response) => {
    const input = request.table4.body.input;
    const result = db.users.get({
      id: input.id,
      email: input.email,
      type: input.type
    }, input.limit, input.offset);
    utils.handleRequest(response, null, result);
  },
  'getTagKeys': (request, response) => {
    const input = request.table4.body.input;
    const result = db.tagKeys.get(input);
    utils.handleRequest(response, null, result);
  },
  'updateTagKeys': (request, response) => {
    const input = request.table4.body.input;
    const result = db.tagKeys.update(input);
    utils.handleRequest(response, null, result);
  },
  'getProductFlags': (request, response) => {
    const input = request.table4.body.input;
    const result = db.product_flags.get(input);
    utils.handleRequest(response, null, result);
  },
  'updateProductFlags': (request, response) => {
    const input = request.table4.body.input;
    const result = db.product_flags.update(input);
    utils.handleRequest(response, null, result);
  },
  'getTags': (request, response) => {
    const input = request.table4.body.input;
    const result = db.tags.get(input);
    utils.handleRequest(response, null, result);
  },
  'updateTags': (request, response) => {
    const input = request.table4.body.input;
    const result = db.tags.update(input);
    utils.handleRequest(response, null, result);
  },
  'getCurrencies': (request, response) => {
    const result = db.currencies.get();
    utils.handleRequest(response, null, result);
  },
  'updateCurrencies': (request, response) => {
    const input = request.table4.body.input;
    const result = db.currencies.update(input);
    utils.handleRequest(response, null, result);
  },
  'getPrices': (request, response) => {
    const input = request.table4.body.input;
    const result = db.prices.get(input);
    utils.handleRequest(response, null, result);
  },
  'updatePrices': (request, response) => {
    const input = request.table4.body.input;
    const result = db.prices.update(input);
    utils.handleRequest(response, null, result);
  },
  'getProductsByIds': (request, response) => {
    const input = request.table4.body.input;
    const options = {
      getComponents: input.getComponents
    }
    delete input.getComponents;
    const result = db.products.getByIds(input, options);
    utils.handleRequest(response, null, result);
  },
  'findProducts': (request, response) => {
    const input = request.table4.body.input;
    const options = {
      getComponents: input.getComponents
    }
    delete input.getComponents;
    const result = db.products.find(input, options);
    utils.handleRequest(response, null, result);
  },
  'updateProducts': (request, response) => {
    const input = request.table4.body.input;
    const result = db.products.update(input);
    utils.handleRequest(response, null, result);
  },
  'getCart': (request, response) => {
    const input = request.table4.body.input;
    db.carts.clean(config.tokenDuration);
    const result = db.carts.get(input);
    utils.handleRequest(response, null, result);
  },
  'updateCart': (request, response) => {
    const input = request.table4.body.input;
    db.carts.clean(config.tokenDuration);
    const result = db.carts.update(input);
    utils.handleRequest(response, null, result);
  },
  'removeCart': (request, response) => {
    const input = request.table4.body.input;
    const result = db.carts.remove(input);
    utils.handleRequest(response, null, result);
  },
  'checkCartItems': (request, response) => {
    const input = request.table4.body.input;
    const result = db.carts.checkCartItems(input);
    utils.handleRequest(response, null, result);
  },
  'getOrder': (request, response) => {
    const input = request.table4.body.input;
    const result = db.orders.get({
      uuid: input.uuid,
      key: input.key
    }).list?.[0];
    utils.handleRequest(response, null, result);
  },
  'getOwnOrders': (request, response) => {
    const input = request.table4.body.input;
    if (!request.table4.user.id) {
      throw 'access_denied';
    }
    const result = db.orders.get({
      user_id: request.table4.user.id
    }, input.limit, input.offset);
    utils.handleRequest(response, null, result);
  },
  'findOrders': (request, response) => {
    const input = request.table4.body.input;
    const result = db.orders.find(input);
    utils.handleRequest(response, null, result);
  },
  'updateOrderStatus': async (request, response) => {
    const input = request.table4.body.input;
    const result = await db.orders.updateStatus({
      user_id: request.table4.user?.id,
      user_type: request.table4.user?.type || config.users.client,
      uuid: input.uuid,
      key: input.key,
      status: input.status
    });
    utils.handleRequest(response, null, result);
  },
  'createOrder': async (request, response) => {
    const input = request.table4.body.input;
    input.user_id = request.table4.user?.id;
    const result = await db.orders.create(input);
    utils.handleRequest(response, null, result);
  },
  'checkOrderPayment': async (request, response) => {
    const input = request.table4.body.input;
    const result = await db.orders.checkPayment({
      user_id: request.table4.user?.id,
      uuid: input.uuid,
      key: input.key
    });
    utils.handleRequest(response, null, result);
  },
  'updateFile': (request, response) => {
    const input = request.table4.body.input;
    const result = db.files.update(input);
    utils.handleRequest(response, null, result);
  }
}

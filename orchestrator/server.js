const fs = require('fs');
const axios = require('axios');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function readRequiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function loadConfig() {
  return {
    port: Number(process.env.ORCHESTRATOR_PORT || 3000),
    paymentUrl: readRequiredEnv('PAYMENT_URL'),
    inventoryUrl: readRequiredEnv('INVENTORY_URL'),
    shippingUrl: readRequiredEnv('SHIPPING_URL'),
    notificationUrl: readRequiredEnv('NOTIFICATION_URL'),
    requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS || 2500)
  };
}

const config = loadConfig();

const DATA_DIR = '/data';
const IDEMPOTENCY_STORE_PATH = path.join(DATA_DIR, 'idempotency-store.json');
const SAGA_STORE_PATH = path.join(DATA_DIR, 'saga-store.json');

function ensureJsonFile(filePath, initialData) {
  const dirPath = path.dirname(filePath);
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, JSON.stringify(initialData, null, 2), 'utf8');
  }
}

function readJsonFile(filePath) {
  ensureJsonFile(filePath, {});
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw || '{}');
}

function writeJsonFile(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

function nowIso() {
  return new Date().toISOString();
}

function payloadHash(payload) {
  const normalized = JSON.stringify(payload);
  const hash = crypto.createHash('sha256').update(normalized).digest('hex');
  return `sha256:${hash}`;
}

function validateCheckoutPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return 'Request body must be a JSON object';
  }
  if (typeof payload.orderId !== 'string' || payload.orderId.trim() === '') {
    return 'Field "orderId" is required and must be a non-empty string';
  }
  if (!Array.isArray(payload.items) || payload.items.length === 0) {
    return 'Field "items" is required and must be a non-empty array';
  }
  if (typeof payload.amount !== 'number') {
    return 'Field "amount" is required and must be numeric';
  }
  if (typeof payload.recipient !== 'string' || payload.recipient.trim() === '') {
    return 'Field "recipient" is required and must be a non-empty string';
  }
  return null;
}

function bootstrapStores() {
  ensureJsonFile(IDEMPOTENCY_STORE_PATH, { records: {} });
  ensureJsonFile(SAGA_STORE_PATH, { sagas: {} });
}

app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

app.get('/debug/trace/:orderId', (req, res) => {
  const sagaStore = readJsonFile(SAGA_STORE_PATH);
  const saga = sagaStore?.sagas?.[req.params.orderId];
  if (!saga) {
    res.status(404).json({ code: 'not_found', message: 'No saga found for this orderId' });
    return;
  }
  res.status(200).json(saga);
});

async function callService(url, stepName, payload, trace) {
  const startTime = nowIso();
  const traceEntry = {
    step: stepName,
    startedAt: startTime
  };

  try {
    const response = await axios.post(url, payload, {
      timeout: config.requestTimeoutMs
    });

    const endTime = nowIso();
    traceEntry.status = 'success';
    traceEntry.finishedAt = endTime;
    traceEntry.durationMs = new Date(endTime) - new Date(startTime);
    trace.push(traceEntry);

    return { success: true, data: response.data };
  } catch (error) {
    const endTime = nowIso();
    traceEntry.finishedAt = endTime;
    traceEntry.durationMs = new Date(endTime) - new Date(startTime);

    let errorType = 'failure';
    if (error.code === 'ECONNABORTED') {
      errorType = 'timeout';
    }

    traceEntry.status = errorType;
    traceEntry.error = errorType;
    trace.push(traceEntry);

    return {
      success: false,
      error: errorType,
      statusCode: errorType === 'timeout' ? 504 : (error.response?.status || 422)
    };
  }
}

async function executeCompensation(compensations, orderId, trace) {
  for (const comp of compensations) {
    const result = await callService(
      comp.url,
      comp.stepName,
      { orderId },
      trace
    );

    if (!result.success) {
      throw {
        step: comp.stepName,
        error: 'compensation_failed',
        statusCode: 422
      };
    }
  }
}


app.post('/checkout', async (req, res) => {
  const idempotencyKey = req.header('Idempotency-Key');
  if (!idempotencyKey) {
    res.status(400).json({
      code: 'validation_error',
      message: 'Idempotency-Key header is required'
    });
    return;
  }

  const validationError = validateCheckoutPayload(req.body);
  if (validationError) {
    res.status(400).json({
      code: 'validation_error',
      message: validationError
    });
    return;
  }

  const requestHash = payloadHash(req.body);
  const idempotencyStore = readJsonFile(IDEMPOTENCY_STORE_PATH);
  if (!idempotencyStore.records) {
    idempotencyStore.records = {};
  }

  const existing = idempotencyStore.records[idempotencyKey];

  if (existing) {
    if (existing.requestHash !== requestHash) {
      res.status(409).json({
        code: 'idempotency_payload_mismatch',
        message: 'This Idempotency-Key is already used for a different payload'
      });
      return;
    }

    if (existing.state === 'completed') {
      res.status(existing.httpStatus).json(existing.response);
      return;
    }

    if (existing.state === 'in_progress') {
      res.status(409).json({
        code: 'idempotency_conflict',
        message: 'Request with this key is already in progress'
      });
      return;
    }

    if (existing.state === 'failed') {
      delete idempotencyStore.records[idempotencyKey];
      writeJsonFile(IDEMPOTENCY_STORE_PATH, idempotencyStore);
    }
  }

  const orderId = req.body.orderId;
  idempotencyStore.records[idempotencyKey] = {
    requestHash,
    state: 'in_progress',
    httpStatus: 202,
    response: {
      orderId,
      status: 'in_progress'
    },
    updatedAt: nowIso()
  };
  writeJsonFile(IDEMPOTENCY_STORE_PATH, idempotencyStore);

  // --------------------------------------------------------------------------
  // TODO (student): Implement full orchestration flow:
  //   1) payment authorize
  //   2) inventory reserve
  //   3) shipping create
  //   4) notification send
  // with strict sequencing, trace recording, timeout handling, compensation,
  // idempotent replay policy, and restart-safe persistence updates.
  // --------------------------------------------------------------------------

  // const trace = [];
  // let currentStep = '';


  const trace = [];

  try {
    console.log("Calling payment service...");

    const payment = await callService(
      `${config.paymentUrl}/payment/authorize`,
      'payment',
      { orderId, amount: req.body.amount },
      trace
    );


    if (!payment.success) {
      throw {
        step: 'payment',
        error: payment.error,
        statusCode: payment.statusCode
      };
    }

    console.log("Calling inventory service...");

    const inventory = await callService(
      `${config.inventoryUrl}/inventory/reserve`,
      'inventory',
      { orderId, items: req.body.items },
      trace
    );

    if (!inventory.success) {
      await executeCompensation([
        { url: `${config.paymentUrl}/payment/refund`, stepName: 'compensate_payment' }
      ], orderId, trace);

      const sagaStore = readJsonFile(SAGA_STORE_PATH);
      if (!sagaStore.sagas) sagaStore.sagas = {};
      sagaStore.sagas[orderId] = {
        idempotencyKey,
        state: 'compensated', // <-- СТАТУС COMPENSATED
        steps: trace,
        updatedAt: nowIso()
      };
      writeJsonFile(SAGA_STORE_PATH, sagaStore);

      throw {
        step: 'inventory',
        error: inventory.error,
        statusCode: inventory.statusCode
      };
    }


    console.log("Calling shipping service...");

    const shipping = await callService(
      `${config.shippingUrl}/shipping/create`,
      'shipping',
      { orderId },
      trace
    );

    if (!shipping.success) {
      await executeCompensation([
        { url: `${config.inventoryUrl}/inventory/release`, stepName: 'compensate_inventory' },
        { url: `${config.paymentUrl}/payment/refund`, stepName: 'compensate_payment' }
      ], orderId, trace);

      const sagaStore = readJsonFile(SAGA_STORE_PATH);
      if (!sagaStore.sagas) sagaStore.sagas = {};
      sagaStore.sagas[orderId] = {
        idempotencyKey,
        state: 'compensated',
        steps: trace,
        updatedAt: nowIso()
      };
      writeJsonFile(SAGA_STORE_PATH, sagaStore);

      throw {
        step: 'shipping',
        error: shipping.error,
        statusCode: shipping.statusCode
      };
    }

    const notification = await callService(
      `${config.notificationUrl}/notification/send`,
      'notification',
      { orderId, recipient: req.body.recipient },
      trace
    );

    if (!notification.success) {
      await executeCompensation([
        { url: `${config.inventoryUrl}/inventory/release`, stepName: 'compensate_inventory' },
        { url: `${config.paymentUrl}/payment/refund`, stepName: 'compensate_payment' }
      ], orderId, trace);

      const sagaStore = readJsonFile(SAGA_STORE_PATH);
      if (!sagaStore.sagas) sagaStore.sagas = {};
      sagaStore.sagas[orderId] = {
        idempotencyKey,
        state: 'compensated',
        steps: trace,
        updatedAt: nowIso()
      };
      writeJsonFile(SAGA_STORE_PATH, sagaStore);

      throw {
        step: 'notification',
        error: notification.error,
        statusCode: notification.statusCode
      };
    }

    const successResponse = {
      orderId,
      status: 'completed',
      trace
    };

    idempotencyStore.records[idempotencyKey] = {
      requestHash,
      state: 'completed',
      httpStatus: 200,
      response: successResponse,
      updatedAt: nowIso()
    };
    writeJsonFile(IDEMPOTENCY_STORE_PATH, idempotencyStore);

    const sagaStore = readJsonFile(SAGA_STORE_PATH);
    if (!sagaStore.sagas) {
      sagaStore.sagas = {};
    }
    sagaStore.sagas[orderId] = {
      idempotencyKey,
      state: 'completed',
      steps: trace,
      updatedAt: nowIso()
    };
    writeJsonFile(SAGA_STORE_PATH, sagaStore);

    res.status(200).json(successResponse);

  } catch (error) {

    const sagaStore = readJsonFile(SAGA_STORE_PATH);
    const sagaExists = sagaStore.sagas && sagaStore.sagas[orderId];


    let statusCode = 422;
    let errorCode = 'failure';

    if (error.error === 'timeout') {
      statusCode = 504;
      errorCode = 'timeout';
    } else if (error.error === 'compensation_failed') {
      statusCode = 422;
      errorCode = 'compensation_failed';
    } else {
      statusCode = error.statusCode || 422;
      errorCode = error.error || 'failure';
    }

    const errorResponse = {
      orderId,
      status: 'failed',
      code: errorCode,
      trace
    };

    idempotencyStore.records[idempotencyKey] = {
      requestHash,
      state: 'failed',
      httpStatus: statusCode,
      response: errorResponse,
      updatedAt: nowIso()
    };
    writeJsonFile(IDEMPOTENCY_STORE_PATH, idempotencyStore);

    if (!sagaExists) {
      sagaStore.sagas[orderId] = {
        idempotencyKey,
        state: 'failed',
        steps: trace,
        updatedAt: nowIso()
      };
      writeJsonFile(SAGA_STORE_PATH, sagaStore);
    }

    res.status(statusCode).json(errorResponse);
  }

});

bootstrapStores();

app.listen(config.port, () => {
  console.log(`[orchestrator] listening on port ${config.port}`);
  console.log('[orchestrator] downstream targets loaded from env', {
    paymentUrl: config.paymentUrl,
    inventoryUrl: config.inventoryUrl,
    shippingUrl: config.shippingUrl,
    notificationUrl: config.notificationUrl,
    requestTimeoutMs: config.requestTimeoutMs
  });
});


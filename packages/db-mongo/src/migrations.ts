import { ObjectId as Oid, type Db, type ObjectId } from 'mongodb';
import { ensureCollection, ensureIndexes, USERNAME_COLLATION, type Migration } from './helpers.js';

const oid = { bsonType: 'objectId' };
const oidOrNull = { bsonType: ['objectId', 'null'] };
const str = { bsonType: 'string' };
const date = { bsonType: 'date' };
const int = { bsonType: ['int', 'long'] };
const encrypted = {
  bsonType: 'object',
  required: ['iv', 'tag', 'data', 'keyId'],
  properties: { iv: str, tag: str, data: str, keyId: str },
};
const standard = { createdAt: date, updatedAt: date, createdBy: str, updatedBy: str };
const standardRequired = ['createdAt', 'updatedAt', 'createdBy', 'updatedBy'];

const identity: Migration = {
  id: '001_identity',
  async up(db) {
    await ensureCollection(db, 'tenants', {
      bsonType: 'object',
      required: [
        'slug',
        'name',
        'legalName',
        'status',
        'stateCode',
        'address',
        'radius',
        'version',
        ...standardRequired,
      ],
      properties: {
        slug: { bsonType: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,39}$' },
        name: str,
        legalName: str,
        status: { enum: ['active', 'suspended', 'deleted'] },
        stateCode: { bsonType: 'string', pattern: '^[0-9]{2}$' },
        gstin: { bsonType: 'string', pattern: '^[0-9A-Z]{15}$' },
        address: { bsonType: 'object', required: ['line1', 'city', 'state', 'pincode'] },
        radius: {
          bsonType: 'object',
          required: ['expiredRate', 'expiredAddressList', 'expiredSessionSecs', 'interimInterval'],
        },
        walletId: oid,
        version: int,
        ...standard,
      },
    });
    await ensureIndexes(db, 'tenants', [
      { key: { slug: 1 }, unique: true },
      {
        key: { 'branding.domain': 1 },
        unique: true,
        partialFilterExpression: { 'branding.domain': { $type: 'string' } },
      },
    ]);

    await ensureCollection(db, 'users', {
      bsonType: 'object',
      required: [
        'tenantId',
        'type',
        'name',
        'roleIds',
        'status',
        'failedLogins',
        'tokenVersion',
        ...standardRequired,
      ],
      properties: {
        tenantId: oidOrNull,
        type: { enum: ['superadmin', 'staff', 'reseller', 'customer'] },
        resellerId: oid,
        subscriberId: oid,
        name: { bsonType: 'string', minLength: 1, maxLength: 120 },
        phone: { bsonType: 'string', pattern: '^\\+[1-9][0-9]{7,14}$' },
        email: { bsonType: 'string', pattern: '^[^A-Z\\s@]+@[^A-Z\\s@]+$' },
        passwordHash: { bsonType: 'string', pattern: '^\\$argon2id\\$' },
        totp: {
          bsonType: 'object',
          required: ['enabled'],
          properties: {
            enabled: { bsonType: 'bool' },
            secret: encrypted,
            pending: encrypted,
            lastUsedStep: int,
          },
        },
        roleIds: { bsonType: 'array', items: oid },
        status: { enum: ['active', 'locked', 'disabled'] },
        failedLogins: int,
        tokenVersion: int,
        lockedUntil: date,
        lastLoginAt: date,
        ...standard,
      },
    });
    await ensureIndexes(db, 'users', [
      {
        key: { tenantId: 1, phone: 1 },
        unique: true,
        partialFilterExpression: { phone: { $type: 'string' } },
      },
      {
        key: { tenantId: 1, email: 1 },
        unique: true,
        partialFilterExpression: { email: { $type: 'string' } },
      },
      { key: { tenantId: 1, type: 1, name: 1 } },
      { key: { resellerId: 1 }, partialFilterExpression: { resellerId: { $exists: true } } },
      { key: { subscriberId: 1 }, partialFilterExpression: { subscriberId: { $exists: true } } },
      { key: { roleIds: 1 } },
    ]);

    await ensureCollection(db, 'roles', {
      bsonType: 'object',
      required: [
        'tenantId',
        'name',
        'scope',
        'permissions',
        'builtIn',
        'requireMfa',
        'createdAt',
        'updatedAt',
      ],
      properties: {
        tenantId: oidOrNull,
        name: { bsonType: 'string', minLength: 1, maxLength: 60 },
        scope: { enum: ['tenant', 'reseller'] },
        permissions: { bsonType: 'array', items: str },
        builtIn: { bsonType: 'bool' },
        requireMfa: { bsonType: 'bool' },
        createdAt: date,
        updatedAt: date,
      },
    });
    await ensureIndexes(db, 'roles', [{ key: { tenantId: 1, name: 1 }, unique: true }]);

    await ensureCollection(db, 'refresh_tokens', {
      bsonType: 'object',
      required: [
        'userId',
        'tenantId',
        'tokenHash',
        'familyId',
        'tokenVersion',
        'mfa',
        'createdAt',
        'expiresAt',
        'familyExpiresAt',
      ],
      properties: {
        userId: oid,
        tenantId: oidOrNull,
        tokenHash: { bsonType: 'string', pattern: '^[0-9a-f]{64}$' },
        familyId: str,
        tokenVersion: int,
        mfa: { enum: ['ok', 'enroll'] },
        expiresAt: date,
        familyExpiresAt: date,
        revokedAt: date,
        revokedReason: { enum: ['rotated', 'logout', 'reuse', 'password', 'admin'] },
      },
    });
    await ensureIndexes(db, 'refresh_tokens', [
      { key: { tokenHash: 1 }, unique: true },
      { key: { familyId: 1 } },
      { key: { userId: 1, revokedAt: 1 } },
      { key: { expiresAt: 1 }, expireAfterSeconds: 0 },
    ]);

    await ensureCollection(db, 'rate_limits');
    await ensureIndexes(db, 'rate_limits', [{ key: { expiresAt: 1 }, expireAfterSeconds: 0 }]);
  },
};

const config: Migration = {
  id: '002_network_config',
  async up(db) {
    await ensureCollection(db, 'nas_devices', {
      bsonType: 'object',
      required: ['tenantId', 'name', 'radiusSecret', 'coaPort', 'status', 'version', ...standardRequired],
      properties: {
        tenantId: oid,
        name: { bsonType: 'string', minLength: 1, maxLength: 64 },
        ip: str,
        deletedIp: str,
        radiusSecret: encrypted,
        coaPort: { bsonType: 'int', minimum: 1, maximum: 65535 },
        routerOsVersion: { enum: ['6', '7'] },
        status: { enum: ['active', 'disabled', 'deleted'] },
        radiusId: int,
        version: int,
        ...standard,
      },
    });
    await ensureIndexes(db, 'nas_devices', [
      { key: { ip: 1 }, unique: true, partialFilterExpression: { ip: { $type: 'string' } } },
      {
        key: { tenantId: 1, name: 1 },
        unique: true,
        partialFilterExpression: { status: { $in: ['active', 'disabled'] } },
      },
      { key: { tenantId: 1, status: 1 } },
    ]);

    const money = { bsonType: ['int', 'long'], minimum: 0 };
    const kbps = { bsonType: 'int', minimum: 8 };
    await ensureCollection(db, 'plans', {
      bsonType: 'object',
      required: [
        'tenantId',
        'name',
        'downloadKbps',
        'uploadKbps',
        'rateLimit',
        'validityDays',
        'simUse',
        'billingTypes',
        'pricePaise',
        'gstRatePercent',
        'hsnSac',
        'extraAttributes',
        'status',
        'version',
        ...standardRequired,
      ],
      properties: {
        tenantId: oid,
        name: { bsonType: 'string', minLength: 1, maxLength: 64 },
        downloadKbps: kbps,
        uploadKbps: kbps,
        rateLimit: { bsonType: 'string', pattern: '^[0-9]+[kM]?/[0-9]+[kM]?( |$)' },
        dataCapBytes: { bsonType: ['int', 'long', 'double'], minimum: 1 },
        fupRate: str,
        validityDays: { bsonType: 'int', minimum: 1, maximum: 3660 },
        simUse: { bsonType: 'int', minimum: 1, maximum: 10 },
        billingTypes: { bsonType: 'array', minItems: 1, items: { enum: ['prepaid', 'postpaid'] } },
        pricePaise: money,
        gstRatePercent: { bsonType: ['int', 'double', 'decimal'], minimum: 0, maximum: 28 },
        hsnSac: { bsonType: 'string', pattern: '^[0-9]{4,8}$' },
        extraAttributes: {
          bsonType: 'array',
          items: {
            bsonType: 'object',
            required: ['attribute', 'op', 'value'],
            properties: { attribute: str, op: { enum: [':=', '=', '+='] }, value: str },
          },
        },
        status: { enum: ['active', 'archived'] },
        radiusId: int,
        version: int,
        ...standard,
      },
    });
    await ensureIndexes(db, 'plans', [
      { key: { tenantId: 1, name: 1 }, unique: true },
      { key: { tenantId: 1, status: 1 } },
    ]);

    await ensureCollection(db, 'outbox', {
      bsonType: 'object',
      required: ['tenantId', 'entity', 'entityId', 'status', 'attempts', 'nextAttemptAt', 'createdAt'],
      properties: {
        tenantId: oid,
        entity: { enum: ['tenant', 'nas', 'plan', 'subscriber'] },
        entityId: oid,
        status: { enum: ['pending', 'processing', 'done'] },
        attempts: int,
        nextAttemptAt: date,
        lockedUntil: date,
        lastError: str,
        createdAt: date,
        doneAt: date,
      },
    });
    await ensureIndexes(db, 'outbox', [
      { key: { status: 1, nextAttemptAt: 1 } },
      { key: { entity: 1, entityId: 1, createdAt: 1 } },
      { key: { doneAt: 1 }, expireAfterSeconds: 30 * 24 * 3600 },
    ]);
  },
};

/** subscribers validator; `statuses` is the status enum as of the migration that applies it. */
const subscribersSchema = (statuses: readonly string[]) => ({
  bsonType: 'object',
  required: [
    'tenantId',
    'resellerId',
    'ancestors',
    'customerNo',
    'pppoePassword',
    'name',
    'phone',
    'address',
    'billingType',
    'status',
    'network',
    'kyc',
    'tags',
    'search',
    'syncStatus',
    'version',
    ...standardRequired,
  ],
  properties: {
    tenantId: oid,
    resellerId: oidOrNull,
    ancestors: { bsonType: 'array', items: oid },
    customerNo: str,
    username: { bsonType: 'string', pattern: '^[A-Za-z0-9._@-]{3,64}$' },
    deletedUsername: str,
    pppoePassword: encrypted,
    name: { bsonType: 'string', minLength: 1, maxLength: 120 },
    phone: { bsonType: 'string', pattern: '^\\+[1-9][0-9]{7,14}$' },
    address: { bsonType: 'object', required: ['line1', 'city', 'state', 'stateCode', 'pincode'] },
    billingType: { enum: ['prepaid', 'postpaid'] },
    planId: oid,
    expiresAt: date,
    status: { enum: [...statuses] },
    network: {
      bsonType: 'object',
      properties: {
        staticIp: str,
        macLock: { bsonType: 'string', pattern: '^([0-9A-F]{2}:){5}[0-9A-F]{2}$' },
        simUse: { bsonType: 'int', minimum: 1, maximum: 10 },
      },
    },
    kyc: { bsonType: 'object', required: ['status'] },
    tags: { bsonType: 'array', items: str },
    search: { bsonType: 'array', items: str },
    syncStatus: { enum: ['synced', 'pending', 'error'] },
    radiusId: int,
    version: int,
    ...standard,
  },
});

const subscribers: Migration = {
  id: '003_subscribers',
  async up(db) {
    await ensureCollection(
      db,
      'subscribers',
      subscribersSchema(['active', 'suspended', 'disabled', 'deleted']),
    );
    await ensureIndexes(db, 'subscribers', [
      {
        key: { tenantId: 1, username: 1 },
        unique: true,
        partialFilterExpression: { username: { $type: 'string' } },
      },
      { key: { tenantId: 1, customerNo: 1 }, unique: true },
      {
        key: { tenantId: 1, 'network.staticIp': 1 },
        unique: true,
        partialFilterExpression: { 'network.staticIp': { $type: 'string' } },
      },
      { key: { tenantId: 1, search: 1 } },
      { key: { tenantId: 1, status: 1, _id: -1 } },
      { key: { tenantId: 1, ancestors: 1, status: 1 } },
      { key: { tenantId: 1, resellerId: 1 } },
      { key: { tenantId: 1, planId: 1 } },
      { key: { tenantId: 1, expiresAt: 1 } },
      { key: { tenantId: 1, phone: 1 } },
      {
        key: { tenantId: 1, syncStatus: 1 },
        partialFilterExpression: { syncStatus: { $in: ['pending', 'error'] } },
      },
    ]);

    await ensureCollection(db, 'coa_log');
    await ensureIndexes(db, 'coa_log', [
      { key: { tenantId: 1, subscriberId: 1, createdAt: -1 } },
      { key: { createdAt: 1 }, expireAfterSeconds: 90 * 24 * 3600 },
    ]);
    await ensureCollection(db, 'counters');
  },
};

const imports: Migration = {
  id: '004_imports',
  async up(db) {
    await ensureCollection(db, 'import_batches', {
      bsonType: 'object',
      required: ['tenantId', 'source', 'fileName', 'status', 'counts', 'errors', 'createdBy', 'createdAt'],
      properties: {
        tenantId: oid,
        source: { enum: ['excel'] },
        status: { enum: ['queued', 'running', 'done', 'failed'] },
        errors: { bsonType: 'array', maxItems: 10_000 },
      },
    });
    await ensureIndexes(db, 'import_batches', [
      { key: { tenantId: 1, createdAt: -1 } },
      { key: { status: 1, createdAt: 1 } },
    ]);
    await ensureCollection(db, 'import_rows');
    await ensureIndexes(db, 'import_rows', [
      { key: { batchId: 1, status: 1, row: 1 } },
      // Queued rows hold encrypted passwords; nothing stays longer than two weeks.
      { key: { createdAt: 1 }, expireAfterSeconds: 14 * 24 * 3600 },
    ]);
    await ensureIndexes(db, 'subscribers', [
      {
        key: { importBatchId: 1, username: 1 },
        partialFilterExpression: { importBatchId: { $exists: true } },
      },
    ]);
  },
};

const audit: Migration = {
  id: '005_audit',
  async up(db) {
    await ensureCollection(db, 'audit_logs', {
      bsonType: 'object',
      required: ['tenantId', 'actor', 'action', 'entity', 'createdAt'],
      properties: {
        tenantId: oidOrNull,
        actor: { bsonType: 'object', required: ['id', 'type', 'name'] },
        action: { bsonType: 'string', pattern: '^[a-z0-9_.-]{3,64}$' },
        entity: { bsonType: 'object', required: ['type', 'id'] },
        createdAt: date,
      },
    });
    await ensureIndexes(db, 'audit_logs', [
      { key: { tenantId: 1, _id: -1 } },
      { key: { tenantId: 1, 'entity.type': 1, 'entity.id': 1, _id: -1 } },
      { key: { tenantId: 1, 'actor.id': 1, _id: -1 } },
      { key: { tenantId: 1, action: 1, _id: -1 } },
    ]);
  },
};

const resellers: Migration = {
  id: '006_resellers',
  async up(db) {
    await ensureCollection(db, 'resellers', {
      bsonType: 'object',
      required: [
        'tenantId',
        'parentId',
        'ancestors',
        'level',
        'code',
        'name',
        'ownerName',
        'creditLimitPaise',
        'canCreateSubResellers',
        'status',
        'version',
        ...standardRequired,
      ],
      properties: {
        tenantId: oid,
        parentId: oidOrNull,
        ancestors: { bsonType: 'array', items: oid },
        level: { bsonType: ['int', 'long'], minimum: 1 },
        code: { bsonType: 'string', pattern: '^R-[0-9]{4,}$' },
        name: str,
        ownerName: str,
        walletId: oid,
        creditLimitPaise: { bsonType: ['int', 'long'], minimum: 0 },
        canCreateSubResellers: { bsonType: 'bool' },
        status: { enum: ['active', 'suspended', 'deleted'] },
        version: int,
        ...standard,
      },
    });
    await ensureIndexes(db, 'resellers', [
      { key: { tenantId: 1, code: 1 }, unique: true },
      { key: { tenantId: 1, parentId: 1, _id: -1 } },
      { key: { tenantId: 1, ancestors: 1 } },
      { key: { tenantId: 1, _id: -1 } },
    ]);
  },
};

const money = { bsonType: ['int', 'long', 'double'] };

const billing: Migration = {
  id: '007_billing',
  async up(db) {
    await ensureCollection(db, 'wallets', {
      bsonType: 'object',
      required: [
        'tenantId',
        'ownerType',
        'ownerId',
        'walletType',
        'parentWalletId',
        'balancePaise',
        'creditLimitPaise',
        'isActive',
        'frozen',
        'version',
      ],
      properties: {
        tenantId: oid,
        ownerType: { enum: ['tenant', 'reseller'] },
        ownerId: oid,
        walletType: { bsonType: 'string', pattern: '^(MASTER|L[0-9]+)$' },
        parentWalletId: oidOrNull,
        balancePaise: money,
        creditLimitPaise: money,
        lowBalanceThresholdPaise: money,
        isActive: { bsonType: 'bool' },
        frozen: { bsonType: 'bool' },
        version: int,
      },
    });
    await ensureIndexes(db, 'wallets', [
      { key: { ownerId: 1 }, unique: true },
      { key: { tenantId: 1, parentWalletId: 1 } },
      { key: { tenantId: 1, balancePaise: 1 } },
    ]);
    await ensureCollection(db, 'wallet_txns', {
      bsonType: 'object',
      required: [
        'tenantId',
        'walletId',
        'type',
        'direction',
        'amountPaise',
        'balanceBeforePaise',
        'balanceAfterPaise',
        'referenceId',
        'description',
        'createdAt',
        'createdBy',
      ],
      properties: {
        tenantId: oid,
        walletId: oid,
        type: { enum: ['TOPUP', 'ALLOCATE', 'RECHARGE', 'REFUND', 'ADJUSTMENT'] },
        direction: { enum: ['credit', 'debit'] },
        amountPaise: { ...money, minimum: 1 },
        balanceBeforePaise: money,
        balanceAfterPaise: money,
        referenceId: oid,
        description: { bsonType: 'string', minLength: 1 },
        createdAt: date,
      },
    });
    await ensureIndexes(db, 'wallet_txns', [
      { key: { walletId: 1, createdAt: -1, _id: -1 } },
      { key: { referenceId: 1 } },
      { key: { tenantId: 1, type: 1, createdAt: -1 } },
      { key: { tenantId: 1, createdAt: -1 } },
    ]);
    await ensureCollection(db, 'wallet_transfers', {
      bsonType: 'object',
      required: [
        'tenantId',
        'fromWalletId',
        'toWalletId',
        'amountPaise',
        'status',
        'idempotencyKey',
        'createdAt',
      ],
      properties: {
        tenantId: oid,
        fromWalletId: oid,
        toWalletId: oid,
        amountPaise: { ...money, minimum: 1 },
        idempotencyKey: str,
      },
    });
    await ensureIndexes(db, 'wallet_transfers', [
      { key: { idempotencyKey: 1 }, unique: true },
      { key: { tenantId: 1, fromWalletId: 1, createdAt: -1 } },
      { key: { tenantId: 1, toWalletId: 1, createdAt: -1 } },
    ]);
    await ensureCollection(db, 'reseller_rates', {
      bsonType: 'object',
      required: [
        'tenantId',
        'buyerId',
        'setById',
        'planId',
        'walletPricePaise',
        'active',
        ...standardRequired,
      ],
      properties: {
        tenantId: oid,
        buyerId: oid,
        setById: oid,
        planId: oid,
        walletPricePaise: { ...money, minimum: 0 },
        active: { bsonType: 'bool' },
        ...standard,
      },
    });
    await ensureIndexes(db, 'reseller_rates', [
      { key: { buyerId: 1, planId: 1 }, unique: true },
      { key: { tenantId: 1, setById: 1 } },
    ]);
    await ensureCollection(db, 'recharges', {
      bsonType: 'object',
      required: [
        'tenantId',
        'subscriberId',
        'planId',
        'ancestors',
        'amountPaise',
        'channel',
        'status',
        'newExpiresAt',
        'idempotencyKey',
        'createdAt',
      ],
      properties: {
        tenantId: oid,
        subscriberId: oid,
        planId: oid,
        ancestors: { bsonType: 'array', items: oid },
        amountPaise: money,
        channel: { enum: ['online', 'reseller_wallet', 'cash', 'staff', 'import'] },
        status: { enum: ['SUCCESS', 'REVERSED'] },
        idempotencyKey: str,
      },
    });
    await ensureIndexes(db, 'recharges', [
      { key: { idempotencyKey: 1 }, unique: true },
      { key: { tenantId: 1, subscriberId: 1, _id: -1 } },
      { key: { tenantId: 1, _id: -1 } },
      { key: { tenantId: 1, ancestors: 1, _id: -1 } },
      { key: { tenantId: 1, siteResellerId: 1, _id: -1 } },
    ]);
    await ensureCollection(db, 'invoices', {
      bsonType: 'object',
      required: [
        'tenantId',
        'subscriberId',
        'ancestors',
        'number',
        'financialYear',
        'type',
        'issueDate',
        'dueDate',
        'seller',
        'buyer',
        'lines',
        'totalPaise',
        'paidPaise',
        'balancePaise',
        'status',
      ],
      properties: {
        tenantId: oid,
        subscriberId: oid,
        number: { bsonType: 'string', maxLength: 16 },
        type: { enum: ['prepaid_recharge', 'postpaid_monthly'] },
        status: { enum: ['issued', 'partially_paid', 'paid', 'overdue', 'cancelled'] },
        totalPaise: money,
      },
    });
    await ensureIndexes(db, 'invoices', [
      { key: { tenantId: 1, financialYear: 1, number: 1 }, unique: true },
      { key: { tenantId: 1, subscriberId: 1, issueDate: -1 } },
      { key: { tenantId: 1, status: 1, dueDate: 1 } },
      { key: { tenantId: 1, _id: -1 } },
      { key: { tenantId: 1, ancestors: 1, _id: -1 } },
      {
        key: { subscriberId: 1, periodStart: 1 },
        unique: true,
        partialFilterExpression: { type: 'postpaid_monthly' },
        name: 'one_postpaid_invoice_per_period',
      },
    ]);
    await ensureCollection(db, 'credit_notes', {
      bsonType: 'object',
      required: ['tenantId', 'invoiceId', 'subscriberId', 'number', 'financialYear', 'reason', 'totalPaise'],
      properties: {
        tenantId: oid,
        invoiceId: oid,
        number: { bsonType: 'string', maxLength: 16 },
        reason: { bsonType: 'string', minLength: 1 },
      },
    });
    await ensureIndexes(db, 'credit_notes', [
      { key: { tenantId: 1, financialYear: 1, number: 1 }, unique: true },
      { key: { invoiceId: 1 }, unique: true },
    ]);
    await ensureCollection(db, 'payments', {
      bsonType: 'object',
      required: ['tenantId', 'subscriberId', 'method', 'amountPaise', 'status', 'purpose', 'createdAt'],
      properties: {
        tenantId: oid,
        subscriberId: oid,
        method: { enum: ['razorpay', 'cashfree', 'cash', 'wallet', 'bank_transfer'] },
        amountPaise: { ...money, minimum: 1 },
        status: { enum: ['created', 'pending', 'captured', 'failed', 'refunded'] },
      },
    });
    await ensureIndexes(db, 'payments', [
      {
        key: { method: 1, 'gateway.paymentId': 1 },
        unique: true,
        partialFilterExpression: { 'gateway.paymentId': { $type: 'string' } },
      },
      { key: { 'gateway.linkId': 1 }, partialFilterExpression: { 'gateway.linkId': { $type: 'string' } } },
      {
        key: { idempotencyKey: 1 },
        unique: true,
        partialFilterExpression: { idempotencyKey: { $type: 'string' } },
      },
      { key: { tenantId: 1, subscriberId: 1, _id: -1 } },
      { key: { tenantId: 1, _id: -1 } },
      { key: { tenantId: 1, ancestors: 1, _id: -1 } },
      { key: { status: 1, method: 1, createdAt: 1 } },
    ]);
    await ensureCollection(db, 'message_templates', {
      bsonType: 'object',
      required: ['tenantId', 'key', 'channel', 'dltTemplateId', 'body', 'active'],
      properties: { tenantId: oid, key: str, dltTemplateId: str, body: str, active: { bsonType: 'bool' } },
    });
    await ensureIndexes(db, 'message_templates', [
      { key: { tenantId: 1, key: 1, channel: 1 }, unique: true },
    ]);
    await ensureCollection(db, 'notifications', {
      bsonType: 'object',
      required: [
        'tenantId',
        'channel',
        'to',
        'templateKey',
        'vars',
        'status',
        'attempts',
        'nextAttemptAt',
        'createdAt',
      ],
      properties: { tenantId: oid, status: { enum: ['queued', 'sent', 'failed', 'skipped'] } },
    });
    await ensureIndexes(db, 'notifications', [
      { key: { status: 1, nextAttemptAt: 1 } },
      { key: { tenantId: 1, _id: -1 } },
      { key: { dedupeKey: 1 }, unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } },
      { key: { createdAt: 1 }, expireAfterSeconds: 180 * 86_400 },
    ]);

    // Wallets for everything that exists already: Master per ISP, then resellers top-down.
    const now = new Date();
    const blank = { receivedPaise: 0, allocatedPaise: 0, rechargedPaise: 0, refundedPaise: 0 };
    for (const t of await db
      .collection('tenants')
      .find({ slug: { $ne: 'platform' } })
      .toArray()) {
      await db.collection('wallets').updateOne(
        { ownerId: t._id },
        {
          $setOnInsert: {
            tenantId: t._id,
            ownerType: 'tenant',
            ownerId: t._id,
            walletType: 'MASTER',
            parentWalletId: null,
            balancePaise: 0,
            creditLimitPaise: 0,
            lowBalanceThresholdPaise: 0,
            isActive: true,
            frozen: false,
            totals: blank,
            version: 0,
            createdAt: now,
            updatedAt: now,
          },
        },
        { upsert: true },
      );
    }
    for (const r of await db
      .collection('resellers')
      .find({ status: { $ne: 'deleted' } })
      .sort({ level: 1 })
      .toArray()) {
      const parent = await db.collection('wallets').findOne({ ownerId: r.parentId ?? r.tenantId });
      if (!parent) continue;
      await db.collection('wallets').updateOne(
        { ownerId: r._id },
        {
          $setOnInsert: {
            tenantId: r.tenantId,
            ownerType: 'reseller',
            ownerId: r._id,
            walletType: `L${r.level}`,
            parentWalletId: parent._id,
            balancePaise: 0,
            creditLimitPaise: r.creditLimitPaise ?? 0,
            lowBalanceThresholdPaise: 500_000,
            isActive: true,
            frozen: false,
            totals: blank,
            version: 0,
            createdAt: now,
            updatedAt: now,
          },
        },
        { upsert: true },
      );
    }
  },
};

const portal: Migration = {
  id: '008_portal',
  async up(db) {
    await ensureCollection(db, 'portal_sessions', {
      bsonType: 'object',
      required: [
        'tenantId',
        'subscriberId',
        'tokenHash',
        'tokenVersion',
        'createdAt',
        'lastSeenAt',
        'expiresAt',
      ],
      properties: {
        tenantId: oid,
        subscriberId: oid,
        tokenHash: { bsonType: 'string', pattern: '^[0-9a-f]{64}$' },
        tokenVersion: int,
        createdAt: date,
        lastSeenAt: date,
        expiresAt: date,
      },
    });
    await ensureIndexes(db, 'portal_sessions', [
      { key: { tokenHash: 1 }, unique: true },
      { key: { subscriberId: 1 } },
      { key: { expiresAt: 1 }, expireAfterSeconds: 0 },
    ]);
  },
};

const tickets: Migration = {
  id: '009_tickets',
  async up(db) {
    await ensureCollection(db, 'tickets', {
      bsonType: 'object',
      required: [
        'tenantId',
        'number',
        'subscriberId',
        'ancestors',
        'subject',
        'category',
        'priority',
        'status',
        'assignee',
        'source',
        'openedBy',
        'messageCount',
        'lastActivityAt',
        'createdAt',
        'updatedAt',
        'version',
      ],
      properties: {
        tenantId: oid,
        number: { bsonType: 'string', pattern: '^T[0-9]{6,}$' },
        subscriberId: oidOrNull,
        ancestors: { bsonType: 'array', items: oid },
        subject: { bsonType: 'string', minLength: 1, maxLength: 160 },
        category: { enum: ['no_internet', 'slow_speed', 'billing', 'plan_change', 'relocation', 'other'] },
        priority: { enum: ['low', 'normal', 'high', 'urgent'] },
        status: { enum: ['open', 'in_progress', 'waiting_customer', 'resolved', 'closed'] },
        assignee: { bsonType: ['object', 'null'] },
        source: { enum: ['portal', 'staff', 'reseller'] },
        messageCount: int,
        version: int,
      },
    });
    await ensureIndexes(db, 'tickets', [
      { key: { tenantId: 1, number: 1 }, unique: true },
      { key: { tenantId: 1, lastActivityAt: -1, _id: -1 } },
      { key: { tenantId: 1, status: 1, lastActivityAt: -1, _id: -1 } },
      { key: { tenantId: 1, 'assignee.id': 1, status: 1, lastActivityAt: -1, _id: -1 } },
      { key: { tenantId: 1, subscriberId: 1, lastActivityAt: -1, _id: -1 } },
      { key: { tenantId: 1, ancestors: 1, lastActivityAt: -1, _id: -1 } },
    ]);
    await ensureCollection(db, 'ticket_events', {
      bsonType: 'object',
      required: ['tenantId', 'ticketId', 'kind', 'author', 'createdAt'],
      properties: {
        tenantId: oid,
        ticketId: oid,
        kind: { enum: ['message', 'note', 'status', 'assign', 'priority'] },
        body: { bsonType: 'string', maxLength: 4000 },
        author: { bsonType: 'object', required: ['type', 'id', 'name'] },
        createdAt: date,
      },
    });
    await ensureIndexes(db, 'ticket_events', [{ key: { ticketId: 1, _id: 1 } }]);
  },
};

/** Date-range report scans (WP 4.4): tenant-wide and per reseller branch. */
const reportIndexes: Migration = {
  id: '010_report_indexes',
  async up(db) {
    await ensureIndexes(db, 'invoices', [
      { key: { tenantId: 1, issueDate: 1 } },
      { key: { tenantId: 1, ancestors: 1, issueDate: 1 } },
    ]);
    await ensureIndexes(db, 'credit_notes', [
      { key: { tenantId: 1, createdAt: 1 } },
      { key: { tenantId: 1, ancestors: 1, createdAt: 1 } },
    ]);
    await ensureIndexes(db, 'payments', [
      { key: { tenantId: 1, status: 1, capturedAt: 1 } },
      { key: { tenantId: 1, ancestors: 1, capturedAt: 1 } },
    ]);
    await ensureIndexes(db, 'recharges', [
      { key: { tenantId: 1, rechargeDate: 1 } },
      { key: { tenantId: 1, ancestors: 1, rechargeDate: 1 } },
    ]);
    await ensureIndexes(db, 'tickets', [{ key: { tenantId: 1, createdAt: 1 } }]);
  },
};

/** Dashboard renewal counts and the list's expiry filter: status + validity, tenant-wide and per branch. */
const renewalIndexes: Migration = {
  id: '011_renewal_indexes',
  async up(db) {
    await ensureIndexes(db, 'subscribers', [
      { key: { tenantId: 1, status: 1, expiresAt: 1 } },
      { key: { tenantId: 1, ancestors: 1, status: 1, expiresAt: 1 } },
    ]);
  },
};

/** Financial insights: new-subscriber counts by join date, and open receivables per reseller branch. */
const insightIndexes: Migration = {
  id: '012_insight_indexes',
  async up(db) {
    await ensureIndexes(db, 'subscribers', [
      { key: { tenantId: 1, createdAt: 1 } },
      { key: { tenantId: 1, ancestors: 1, createdAt: 1 } },
    ]);
    await ensureIndexes(db, 'invoices', [{ key: { tenantId: 1, ancestors: 1, status: 1, dueDate: 1 } }]);
  },
};

/** DPDP: who viewed which customer's data (WP 4.6); kept ~3 years by TTL. */
export const ACCESS_LOG_TTL_SECS = 1100 * 86_400;
const accessLogs: Migration = {
  id: '013_access_logs',
  async up(db) {
    await ensureCollection(db, 'access_logs', {
      bsonType: 'object',
      required: ['tenantId', 'actor', 'entity', 'route', 'at'],
      properties: { tenantId: oidOrNull, at: date },
    });
    await ensureIndexes(db, 'access_logs', [
      { key: { tenantId: 1, 'entity.type': 1, 'entity.id': 1, at: -1 } },
      { key: { tenantId: 1, 'actor.id': 1, at: -1 } },
      { key: { at: 1 }, expireAfterSeconds: ACCESS_LOG_TTL_SECS },
    ]);
  },
};

/** Old BharatRadius importer (WP 4.7): legacy id → new id, and one record per apply run. */
const legacyImport: Migration = {
  id: '014_legacy_import',
  async up(db) {
    await ensureIndexes(db, 'legacy_map', [{ key: { tenantId: 1, kind: 1 } }]);
    await ensureIndexes(db, 'legacy_runs', [{ key: { tenantId: 1, startedAt: -1 } }]);
  },
};

/** Usernames unique ignoring case. Fails with the clashing names (fix them first) rather than half-applying. */
const usernameCaseInsensitive: Migration = {
  id: '015_username_case_insensitive',
  async up(db) {
    const subs = db.collection('subscribers');
    const clashes = await subs
      .aggregate<{ _id: { t: unknown; u: string }; names: string[] }>([
        { $match: { username: { $type: 'string', $ne: '' } } },
        {
          $group: {
            _id: { t: '$tenantId', u: { $toLower: '$username' } },
            names: { $push: '$username' },
            n: { $sum: 1 },
          },
        },
        { $match: { n: { $gt: 1 } } },
        { $limit: 20 },
      ])
      .toArray();
    if (clashes.length) {
      throw new Error(
        `usernames differing only in case: ${clashes.map((c) => c.names.join(' / ')).join('; ')} — rename, then rerun`,
      );
    }
    const name = 'tenantId_1_username_ci';
    const existing = await subs.indexes();
    if (!existing.some((i) => i.name === name)) {
      await subs.createIndex(
        { tenantId: 1, username: 1 },
        {
          name,
          unique: true,
          collation: USERNAME_COLLATION,
          partialFilterExpression: { username: { $type: 'string' } },
        },
      );
    }
    if (existing.some((i) => i.name === 'tenantId_1_username_1'))
      await subs.dropIndex('tenantId_1_username_1');
  },
};

/** F-7: resellers ask the wallet above them for a top-up; the parent approves (a normal transfer) or rejects. */
const topupRequests: Migration = {
  id: '016_topup_requests',
  async up(db) {
    const oid = { bsonType: 'objectId' };
    await ensureCollection(db, 'topup_requests', {
      bsonType: 'object',
      required: [
        'tenantId',
        'resellerId',
        'walletId',
        'parentWalletId',
        'ancestors',
        'amountPaise',
        'status',
        'createdBy',
        'createdAt',
        'updatedAt',
      ],
      properties: {
        tenantId: oid,
        resellerId: oid,
        walletId: oid,
        parentWalletId: oid,
        ancestors: { bsonType: 'array', items: oid },
        amountPaise: { bsonType: ['int', 'long'], minimum: 1 },
        approvedPaise: { bsonType: ['int', 'long'], minimum: 1 },
        paidVia: { enum: ['cash', 'upi', 'bank'] },
        status: { enum: ['pending', 'approved', 'rejected', 'cancelled'] },
        transferId: oid,
      },
    });
    await ensureIndexes(db, 'topup_requests', [
      { key: { tenantId: 1, parentWalletId: 1, status: 1, createdAt: -1 } },
      { key: { tenantId: 1, walletId: 1, createdAt: -1 } },
    ]);
  },
};

/** WP 4.5: KYC / CAF documents (files encrypted in the private store; rows hold keys and metadata only). */
const kycDocuments: Migration = {
  id: '017_kyc_documents',
  async up(db) {
    const oid = { bsonType: 'objectId' };
    await ensureCollection(db, 'kyc_documents', {
      bsonType: 'object',
      required: [
        'tenantId',
        'subscriberId',
        'ancestors',
        'kind',
        'storageKey',
        'sha256',
        'mimeType',
        'sizeBytes',
        'uploadedBy',
        'uploadedVia',
        'createdAt',
      ],
      properties: {
        tenantId: oid,
        subscriberId: oid,
        ancestors: { bsonType: 'array', items: oid },
        kind: {
          enum: [
            'aadhaar',
            'pan',
            'voter_id',
            'passport',
            'driving_licence',
            'photo',
            'caf_signed',
            'address_proof',
            'other',
          ],
        },
        storageKey: { bsonType: 'string' },
        sizeBytes: { bsonType: ['int', 'long'], minimum: 1 },
        uploadedVia: { enum: ['staff', 'reseller', 'portal', 'import'] },
      },
    });
    await ensureIndexes(db, 'kyc_documents', [
      { key: { tenantId: 1, subscriberId: 1, createdAt: -1 } },
      { key: { tenantId: 1, ancestors: 1 } },
      { key: { storageKey: 1 }, unique: true },
    ]);
  },
};

/** Resellers add routers: a router may belong to a reseller branch. */
const resellerRouters: Migration = {
  id: '018_reseller_routers',
  async up(db) {
    await ensureIndexes(db, 'nas_devices', [
      { key: { tenantId: 1, resellerId: 1 }, partialFilterExpression: { resellerId: { $type: 'objectId' } } },
      { key: { tenantId: 1, ancestors: 1 }, partialFilterExpression: { ancestors: { $type: 'array' } } },
    ]);
  },
};

/** WP 5.9: static IP subscribers log in by MAC, so a MAC belongs to one static subscriber per ISP. */
const connectionTypes: Migration = {
  id: '019_connection_types',
  async up(db) {
    await ensureIndexes(db, 'subscribers', [
      {
        key: { tenantId: 1, 'network.macLock': 1 },
        name: 'tenantId_1_static_mac',
        unique: true,
        partialFilterExpression: { connectionType: 'static', 'network.macLock': { $type: 'string' } },
      },
    ]);
  },
};

/**
 * Plans become opt-in per reseller (an active rate row = selected by the level above). Wallet price may be absent
 * (follows the plan price). Backfill: every reseller keeps every active plan it could sell before (no row, or an
 * active one), so nobody loses a plan when this ships.
 */
const planSelection: Migration = {
  id: '020_plan_selection',
  async up(db) {
    await ensureCollection(db, 'reseller_rates', {
      bsonType: 'object',
      required: ['tenantId', 'buyerId', 'setById', 'planId', 'active', ...standardRequired],
      properties: {
        tenantId: oid,
        buyerId: oid,
        setById: oid,
        planId: oid,
        walletPricePaise: { ...money, minimum: 0 },
        customerPricePaise: { ...money, minimum: 0 },
        active: { bsonType: 'bool' },
        ...standard,
      },
    });
    type R = { _id: ObjectId; tenantId: ObjectId; parentId?: ObjectId | null; ancestors: ObjectId[] };
    type P = { _id: ObjectId; resellerId?: ObjectId };
    const now = new Date();
    const plansOf = new Map<string, P[]>();
    const resellers = db
      .collection<R>('resellers')
      .find({ status: { $ne: 'deleted' } }, { projection: { tenantId: 1, parentId: 1, ancestors: 1 } });
    for await (const r of resellers) {
      const t = r.tenantId.toHexString();
      if (!plansOf.has(t)) {
        plansOf.set(
          t,
          await db
            .collection<P>('plans')
            .find({ tenantId: r.tenantId, status: 'active' }, { projection: { resellerId: 1 } })
            .toArray(),
        );
      }
      const chain = r.ancestors.map((a) => a.toHexString());
      const offered = plansOf
        .get(t)!
        .filter((p) => !p.resellerId || chain.includes(p.resellerId.toHexString()));
      if (!offered.length) continue;
      await db.collection('reseller_rates').bulkWrite(
        offered.map((p) => ({
          updateOne: {
            filter: { buyerId: r._id, planId: p._id },
            update: {
              $setOnInsert: {
                tenantId: r.tenantId,
                buyerId: r._id,
                setById: r.parentId ?? r.tenantId,
                planId: p._id,
                active: true,
                createdAt: now,
                updatedAt: now,
                createdBy: 'migration:020',
                updatedBy: 'migration:020',
              },
            },
            upsert: true,
          },
        })),
        { ordered: false },
      );
    }
  },
};

/** Samadhan / Drishyam integrations: server keys, the event log (webhooks + replay), router incidents. */
const integrations: Migration = {
  id: '021_integrations',
  async up(db) {
    await ensureCollection(db, 'integration_clients', {
      bsonType: 'object',
      required: ['tenantId', 'name', 'keyId', 'keyHash', 'scopes', 'ipAllow', 'status', ...standardRequired],
      properties: {
        tenantId: oid,
        name: str,
        keyId: { bsonType: 'string', pattern: '^[0-9a-f]{16}$' },
        keyHash: { bsonType: 'string', pattern: '^[0-9a-f]{64}$' },
        scopes: { bsonType: 'array', minItems: 1, items: { enum: ['customer', 'staff'] } },
        ipAllow: { bsonType: 'array', minItems: 1, items: str },
        webhook: {
          bsonType: 'object',
          required: ['url', 'secret'],
          properties: { url: str, secret: encrypted, cursor: oid },
        },
        status: { enum: ['active', 'disabled'] },
        ...standard,
      },
    });
    await ensureIndexes(db, 'integration_clients', [
      { key: { keyId: 1 }, unique: true },
      { key: { tenantId: 1, status: 1 } },
    ]);
    await ensureIndexes(db, 'integration_events', [
      { key: { key: 1 }, unique: true },
      { key: { tenantId: 1, _id: 1 } },
      { key: { createdAt: 1 }, expireAfterSeconds: 7 * 24 * 3600 },
    ]);
    await ensureIndexes(db, 'webhook_deliveries', [
      { key: { clientId: 1, eventId: 1 }, unique: true },
      { key: { status: 1, nextAttemptAt: 1 } },
      { key: { createdAt: 1 }, expireAfterSeconds: 7 * 24 * 3600 },
    ]);
    await ensureIndexes(db, 'incidents', [
      { key: { tenantId: 1, status: 1, startedAt: -1 } },
      { key: { tenantId: 1, nasId: 1, status: 1 } },
      { key: { tenantId: 1, affected: 1, status: 1 } },
    ]);
    await ensureIndexes(db, 'nas_health', [{ key: { tenantId: 1 } }]);
    await ensureIndexes(db, 'subscribers', [{ key: { tenantId: 1, updatedAt: 1 } }]);
  },
};

/** One-line router install: the setup link is looked up by its token hash (public route, any tenant). */
const routerSetup: Migration = {
  id: '022_router_setup',
  async up(db) {
    await ensureIndexes(db, 'nas_devices', [
      {
        key: { 'setup.tokenHash': 1 },
        name: 'setup_token',
        unique: true,
        partialFilterExpression: { 'setup.tokenHash': { $type: 'string' } },
      },
    ]);
  },
};

/** Router setup checklist: latest CoA results per router. */
const coaByNas: Migration = {
  id: '023_coa_log_by_nas',
  async up(db) {
    await ensureIndexes(db, 'coa_log', [
      { key: { tenantId: 1, nasIp: 1, createdAt: -1 }, name: 'tenant_nas_time' },
    ]);
  },
};

/** Router setup: automatic verification jobs are claimed by due time. */
const setupAutoVerify: Migration = {
  id: '024_setup_auto_verify',
  async up(db) {
    await ensureIndexes(db, 'nas_devices', [
      {
        key: { 'setup.autoVerify.nextAt': 1 },
        name: 'setup_auto_verify',
        // nextAt exists only while a job is scheduled or running (running: when it may be reclaimed).
        partialFilterExpression: { 'setup.autoVerify.nextAt': { $exists: true } },
      },
    ]);
  },
};

/** IP pools per router (H8 parity), and resellers' router self-register links looked up by token hash. */
const ipPools: Migration = {
  id: '025_ip_pools_router_enroll',
  async up(db) {
    await ensureCollection(db, 'ip_pools', {
      bsonType: 'object',
      required: ['tenantId', 'nasId', 'name', 'cidr', 'tag', 'status', 'createdAt', 'updatedAt'],
      properties: {
        tenantId: { bsonType: 'objectId' },
        nasId: { bsonType: 'objectId' },
        name: { bsonType: 'string', maxLength: 64 },
        cidr: { bsonType: 'string', maxLength: 18 },
        tag: { enum: ['private', 'public'] },
        status: { enum: ['active', 'inactive'] },
      },
    });
    await ensureIndexes(db, 'ip_pools', [
      { key: { tenantId: 1, nasId: 1, name: 1 }, unique: true },
      { key: { tenantId: 1, name: 1 } },
    ]);
    await ensureIndexes(db, 'resellers', [
      {
        key: { 'routerEnroll.tokenHash': 1 },
        name: 'router_enroll_token',
        unique: true,
        partialFilterExpression: { 'routerEnroll.tokenHash': { $exists: true } },
      },
    ]);
  },
};

/** integration_clients validator; `scopes` is the scope enum as of the migration that applies it. */
const integrationClientsSchema = (scopes: readonly string[], extra: Record<string, unknown> = {}) => ({
  bsonType: 'object',
  required: ['tenantId', 'name', 'keyId', 'keyHash', 'scopes', 'ipAllow', 'status', ...standardRequired],
  properties: {
    tenantId: oid,
    name: str,
    keyId: { bsonType: 'string', pattern: '^[0-9a-f]{16}$' },
    keyHash: { bsonType: 'string', pattern: '^[0-9a-f]{64}$' },
    scopes: { bsonType: 'array', minItems: 1, items: { enum: [...scopes] } },
    ipAllow: { bsonType: 'array', items: str },
    expiresAt: date,
    seen: {
      bsonType: 'array',
      maxItems: 50,
      items: {
        bsonType: 'object',
        required: ['ip', 'firstAt', 'lastAt'],
        properties: { ip: str, firstAt: date, lastAt: date },
      },
    },
    alerts: { bsonType: 'object', properties: { new_address: date, bulk_sensitive: date } },
    webhook: {
      bsonType: 'object',
      required: ['url', 'secret'],
      properties: { url: str, secret: encrypted, cursor: oid },
    },
    status: { enum: ['active', 'disabled'] },
    ...standard,
    ...extra,
  },
});

/** Per-key rate limit and the customer-search alert (migration 029 on). */
const keyLimits = {
  rateLimit: {
    bsonType: 'object',
    required: ['perSecond', 'burst'],
    additionalProperties: false,
    properties: {
      perSecond: { bsonType: ['int', 'long', 'double'], minimum: 1 },
      burst: { bsonType: ['int', 'long', 'double'], minimum: 1 },
    },
  },
  alerts: { bsonType: 'object', properties: { new_address: date, bulk_sensitive: date, bulk_search: date } },
};

/** Integration keys: no IP lock needed (empty ipAllow = any address), optional expiry, seen addresses, alerts. */
const integrationKeysAnyIp: Migration = {
  id: '027_integration_keys_any_ip',
  async up(db) {
    await ensureCollection(db, 'integration_clients', integrationClientsSchema(['customer', 'staff']));
  },
};

const macBind: Migration = {
  id: '026_mac_bind',
  async up(db) {
    // The MAC bind sweep reads only subscribers waiting to bind (Reset MAC ID).
    await ensureIndexes(db, 'subscribers', [
      {
        key: { 'network.macBindPending.since': 1 },
        name: 'mac_bind_pending',
        partialFilterExpression: { 'network.macBindPending': { $exists: true } },
      },
    ]);
  },
};

/**
 * Integration per-customer API: invoices newest first by subscriber (payments and recharges already have it), and
 * the `ops` key scope.
 */
const integrationCustomerApi: Migration = {
  id: '028_integration_customer_api',
  async up(db) {
    await ensureIndexes(db, 'invoices', [{ key: { tenantId: 1, subscriberId: 1, _id: -1 } }]);
    // Keys may hold the `ops` scope (kick, MAC reset). Only the scope enum changes.
    await ensureCollection(db, 'integration_clients', integrationClientsSchema(['customer', 'staff', 'ops']));
  },
};

/** Integration keys may carry their own rate limit (rateLimit); search has its own bulk alert. Validator only. */
const integrationRateLimit: Migration = {
  id: '029_integration_rate_limit',
  async up(db) {
    await ensureCollection(
      db,
      'integration_clients',
      integrationClientsSchema(['customer', 'staff', 'ops'], keyLimits),
    );
  },
};

/** Integration keys may hold the `reseller` scope (reseller app API). Only the scope enum changes. */
const integrationResellerScope: Migration = {
  id: '030_integration_reseller_scope',
  async up(db) {
    await ensureCollection(
      db,
      'integration_clients',
      integrationClientsSchema(['customer', 'staff', 'ops', 'reseller'], keyLimits),
    );
  },
};

/** integration_clients.webhook as of migration 031 (event-type filter). */
const webhookV031 = {
  bsonType: 'object',
  required: ['url', 'secret'],
  properties: {
    url: str,
    secret: encrypted,
    cursor: oid,
    // The event types as of this migration (a later type needs a later migration).
    types: {
      bsonType: 'array',
      items: {
        enum: [
          'subscriber.updated',
          'subscriber.status_changed',
          'subscriber.phone_changed',
          'subscriber.deleted',
          'payment.captured',
          'recharge.completed',
          'nas.down',
          'nas.up',
          'incident.opened',
          'incident.resolved',
          'auth.reject_burst',
          'customer.expiring',
          'wallet.low_balance',
          'wallet.frozen',
          'topup_request.created',
          'topup_request.decided',
          'reseller.suspended',
        ],
      },
    },
  },
};

/**
 * Reseller app API money routes and new events: idempotency records (TTL), top-up sweeps by time, the webhook
 * event-type filter (validator). No existing document changes.
 */
const integrationMoneyEvents: Migration = {
  id: '031_integration_money_events',
  async up(db) {
    await ensureIndexes(db, 'integration_idempotency', [{ key: { expiresAt: 1 }, expireAfterSeconds: 0 }]);
    await ensureIndexes(db, 'topup_requests', [
      { key: { tenantId: 1, createdAt: 1 } },
      { key: { tenantId: 1, decidedAt: 1 }, partialFilterExpression: { decidedAt: { $exists: true } } },
    ]);
    await ensureIndexes(db, 'integration_wallet_state', [{ key: { tenantId: 1 } }]);
    await ensureCollection(
      db,
      'integration_clients',
      integrationClientsSchema(['customer', 'staff', 'ops', 'reseller'], {
        ...keyLimits,
        webhook: webhookV031,
      }),
    );
  },
};

/**
 * App-key money controls: a per-key money cap per hour, the high_impact and money_cap alerts and what they counted
 * (alert text). Validator only; no document changes.
 */
const integrationMoneyControls: Migration = {
  id: '032_integration_money_controls',
  async up(db) {
    await ensureCollection(
      db,
      'integration_clients',
      integrationClientsSchema(['customer', 'staff', 'ops', 'reseller'], {
        ...keyLimits,
        webhook: webhookV031,
        moneyCapPaisePerHour: { bsonType: ['int', 'long', 'double'], minimum: 1 },
        alerts: {
          bsonType: 'object',
          properties: {
            new_address: date,
            bulk_sensitive: date,
            bulk_search: date,
            high_impact: date,
            money_cap: date,
          },
        },
        alertDetail: { bsonType: 'object' },
      }),
    );
  },
};

/** Bulk renewal: one batch per Idempotency-Key (same transaction as its recharges), kept for replays and audit. */
const rechargeBatches: Migration = {
  id: '033_recharge_batches',
  async up(db) {
    await ensureCollection(db, 'recharge_batches', {
      bsonType: 'object',
      required: [
        'tenantId',
        'idempotencyKey',
        'requestHash',
        'subscriberIds',
        'totalPaise',
        'actorId',
        'createdAt',
      ],
      properties: {
        tenantId: oid,
        idempotencyKey: str,
        requestHash: str,
        subscriberIds: { bsonType: 'array', items: oid },
        totalPaise: { ...money, minimum: 0 },
        actorId: str,
        createdAt: date,
      },
    });
    await ensureIndexes(db, 'recharge_batches', [
      { key: { tenantId: 1, idempotencyKey: 1 }, unique: true },
      { key: { tenantId: 1, createdAt: -1 } },
    ]);
  },
};

/**
 * Adds statuses to the status enum of the current subscribers validator and changes nothing else, so validator
 * migrations keep each other's changes whichever runs first.
 */
async function addSubscriberStatuses(db: Db, statuses: string[]) {
  const [info] = await db.listCollections({ name: 'subscribers' }).toArray();
  const current = (
    info as { options?: { validator?: { $jsonSchema?: Record<string, unknown> } } } | undefined
  )?.options?.validator?.$jsonSchema;
  const schema = structuredClone(
    current ?? subscribersSchema(['active', 'suspended', 'disabled', 'deleted']),
  ) as { properties: { status: { enum: string[] } } };
  schema.properties.status = { enum: [...new Set([...schema.properties.status.enum, ...statuses])] };
  await ensureCollection(db, 'subscribers', schema);
}

/** Import statuses `inactive` (logs in like active) and `new` (blocked until a plan is assigned). Validator only. */
const subscriberNewInactive: Migration = {
  id: '034_subscriber_new_inactive',
  up: (db) => addSubscriberStatuses(db, ['inactive', 'new']),
};

/**
 * Password learning (docs/design/password-learning.md): a pending subscriber has no PPPoE password yet. The current
 * validator is patched, not rewritten, so it composes with other validator migrations in either order.
 */
const passwordLearning: Migration = {
  id: '035_password_learning',
  async up(db) {
    const [info] = await db.listCollections({ name: 'subscribers' }).toArray();
    const current = (
      info as { options?: { validator?: { $jsonSchema?: Record<string, unknown> } } } | undefined
    )?.options?.validator?.$jsonSchema;
    if (current) {
      const schema = structuredClone(current) as {
        required?: string[];
        properties?: Record<string, unknown>;
        anyOf?: unknown[];
      };
      schema.required = (schema.required ?? []).filter((k) => k !== 'pppoePassword');
      schema.properties = {
        ...schema.properties,
        passwordState: { enum: ['pending', 'learned'] },
        learnEpoch: int,
        learned: { bsonType: 'object', required: ['at', 'mode'] },
      };
      schema.anyOf = [
        { required: ['pppoePassword'] },
        { required: ['passwordState'], properties: { passwordState: { enum: ['pending'] } } },
      ];
      await ensureCollection(db, 'subscribers', schema);
    }
    // Outbox: a new entity, learn_window (a reseller's window, synced to RADIUS learn_windows).
    const [ob] = await db.listCollections({ name: 'outbox' }).toArray();
    const obSchema = (
      ob as { options?: { validator?: { $jsonSchema?: Record<string, unknown> } } } | undefined
    )?.options?.validator?.$jsonSchema;
    const entity = (obSchema?.properties as Record<string, { enum?: string[] }> | undefined)?.entity;
    if (obSchema && entity?.enum && !entity.enum.includes('learn_window')) {
      const next = structuredClone(obSchema) as { properties: Record<string, { enum: string[] }> };
      next.properties.entity!.enum.push('learn_window');
      await ensureCollection(db, 'outbox', next);
    }
    await ensureIndexes(db, 'subscribers', [
      {
        key: { tenantId: 1, resellerId: 1, passwordState: 1 },
        name: 'tenantId_1_resellerId_1_passwordState_1',
        partialFilterExpression: { passwordState: { $type: 'string' } },
      },
    ]);
  },
};

/** Adds properties to a collection's current validator (patched, not rewritten; composes in either order). */
async function addProperties(db: Db, name: string, props: Record<string, unknown>) {
  const [info] = await db.listCollections({ name }).toArray();
  const current = (
    info as { options?: { validator?: { $jsonSchema?: Record<string, unknown> } } } | undefined
  )?.options?.validator?.$jsonSchema;
  if (!current) return;
  const schema = structuredClone(current) as { properties?: Record<string, unknown> };
  schema.properties = { ...schema.properties, ...props };
  await ensureCollection(db, name, schema);
}

/**
 * Per-router address pools (docs/design/per-router-ip-pools.md): a plan's address type picks the login router's
 * default pool. A pool becomes default only where it is the router's only active, offered pool of its tag; elsewhere
 * the panel asks. No plan gets a type, so RADIUS replies stay as they were.
 */
const ipAddressTypes: Migration = {
  id: '036_ip_address_types',
  async up(db) {
    await addProperties(db, 'plans', { addressType: { enum: ['private_dynamic', 'public_dynamic'] } });
    await addProperties(db, 'ip_pools', { default: { bsonType: 'bool' } });
    await ensureIndexes(db, 'ip_pools', [
      {
        key: { tenantId: 1, nasId: 1, tag: 1 },
        name: 'one_default_per_router_tag',
        unique: true,
        partialFilterExpression: { default: true },
      },
    ]);
    const groups = await db
      .collection('ip_pools')
      .aggregate<{ _id: { tenantId: ObjectId; nasId: ObjectId }; ids: ObjectId[]; hasDefault: boolean }>([
        { $match: { status: 'active', provisioning: true } },
        {
          $group: {
            _id: { tenantId: '$tenantId', nasId: '$nasId', tag: '$tag' },
            ids: { $push: '$_id' },
            hasDefault: { $max: { $eq: ['$default', true] } },
          },
        },
        { $match: { 'ids.1': { $exists: false }, hasDefault: false } },
      ])
      .toArray();
    if (!groups.length) return;
    await db
      .collection('ip_pools')
      .updateMany({ _id: { $in: groups.flatMap((g) => g.ids) } }, { $set: { default: true } });
    // The routers' RADIUS rows carry the default pool names: sync them.
    const now = new Date();
    const routers = new Map(groups.map((g) => [g._id.nasId.toHexString(), g._id]));
    await db.collection('outbox').insertMany(
      [...routers.values()].map((r) => ({
        _id: new Oid(),
        tenantId: r.tenantId,
        entity: 'nas',
        entityId: r.nasId,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: now,
        createdAt: now,
      })),
    );
  },
};

/** Fixed public IPs (part b): plans may be public_fixed; pools may be fixed (assigned one address per subscriber). */
const fixedPublicIps: Migration = {
  id: '037_fixed_public_ips',
  async up(db) {
    await addProperties(db, 'plans', {
      addressType: { enum: ['private_dynamic', 'public_dynamic', 'public_fixed'] },
    });
    await addProperties(db, 'ip_pools', { use: { enum: ['dynamic', 'fixed'] } });
    await ensureIndexes(db, 'subscribers', [
      {
        key: { tenantId: 1, 'network.fixedPoolId': 1 },
        name: 'fixed_ip_pool',
        partialFilterExpression: { 'network.fixedPoolId': { $exists: true } },
      },
    ]);
  },
};

/** Advanced IP addressing is a per-ISP feature the platform owner turns on (CLI tenant-feature): off for all. */
const tenantFeatures: Migration = {
  id: '038_tenant_features',
  async up(db) {
    await db
      .collection('tenants')
      .updateMany(
        { 'features.advancedAddressing': { $exists: false } },
        { $set: { 'features.advancedAddressing': false } },
      );
  },
};

/** Status `terminated` (service ended: no login, no recharge until activated). Validator only. */
const subscriberTerminated: Migration = {
  id: '039_subscriber_terminated',
  up: (db) => addSubscriberStatuses(db, ['terminated']),
};

/** A ₹0 sale has a ₹0 ledger entry. Validator only. */
const zeroLedgerEntry: Migration = {
  id: '040_zero_ledger_entry',
  async up(db) {
    const [info] = await db.listCollections({ name: 'wallet_txns' }).toArray();
    const schema = structuredClone(
      (info as unknown as { options: { validator: { $jsonSchema: Record<string, unknown> } } }).options
        .validator.$jsonSchema,
    ) as { properties: Record<string, unknown> };
    schema.properties.amountPaise = { ...money, minimum: 0 };
    await ensureCollection(db, 'wallet_txns', schema);
  },
};

/** App tokens (hash only). New collection. */
const appTokensStore: Migration = {
  id: '041_app_tokens',
  async up(db) {
    await ensureCollection(db, 'app_tokens', {
      bsonType: 'object',
      required: ['tenantId', 'clientId', 'subject', 'resellerId', 'tokenHash', 'expiresAt', 'createdAt'],
      additionalProperties: false,
      properties: {
        _id: oid,
        tenantId: oid,
        clientId: oid,
        subject: {
          oneOf: [
            {
              bsonType: 'object',
              required: ['type', 'userId'],
              additionalProperties: false,
              properties: { type: { enum: ['user'] }, userId: oid },
            },
            {
              bsonType: 'object',
              required: ['type', 'name'],
              additionalProperties: false,
              properties: { type: { enum: ['service'] }, name: { ...str, minLength: 1, maxLength: 64 } },
            },
          ],
        },
        resellerId: oidOrNull,
        tokenHash: { bsonType: 'string', pattern: '^[0-9a-f]{64}$' },
        expiresAt: date,
        withdrawnAt: date,
        createdAt: date,
      },
    });
    await ensureIndexes(db, 'app_tokens', [
      { key: { tokenHash: 1 }, unique: true },
      { key: { expiresAt: 1 }, expireAfterSeconds: 0 },
    ]);
  },
};

export const MIGRATIONS: readonly Migration[] = [
  identity,
  config,
  subscribers,
  imports,
  audit,
  resellers,
  billing,
  portal,
  tickets,
  reportIndexes,
  renewalIndexes,
  insightIndexes,
  accessLogs,
  legacyImport,
  usernameCaseInsensitive,
  topupRequests,
  kycDocuments,
  resellerRouters,
  connectionTypes,
  planSelection,
  integrations,
  routerSetup,
  coaByNas,
  setupAutoVerify,
  ipPools,
  macBind,
  integrationKeysAnyIp,
  integrationCustomerApi,
  integrationRateLimit,
  integrationResellerScope,
  integrationMoneyEvents,
  integrationMoneyControls,
  rechargeBatches,
  subscriberNewInactive,
  passwordLearning,
  ipAddressTypes,
  fixedPublicIps,
  tenantFeatures,
  subscriberTerminated,
  zeroLedgerEntry,
  appTokensStore,
];

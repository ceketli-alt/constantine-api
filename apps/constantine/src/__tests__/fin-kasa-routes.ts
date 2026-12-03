/** F7 kasa rota listesi (fin-kasa-server-on / -off testleri; test dosyası DEĞİL). */
export const KASA_ROUTES = [
  'GET /functions/v1/fin/accounts', 'GET /functions/v1/fin/accounts/:id/movements', 'GET /functions/v1/fin/adjusts',
  'GET /functions/v1/fin/balances', 'GET /functions/v1/fin/counts', 'GET /functions/v1/fin/exchange/quote',
  'GET /functions/v1/fin/expense/payments', 'GET /functions/v1/fin/expense/sources', 'GET /functions/v1/fin/handovers',
  'GET /functions/v1/fin/kasa/reconcile', 'GET /functions/v1/fin/merkez/allocations',
  'POST /functions/v1/fin/accounts', 'POST /functions/v1/fin/adjust', 'POST /functions/v1/fin/adjust/:id/approve',
  'POST /functions/v1/fin/adjust/:id/reject', 'POST /functions/v1/fin/adjust/:id/withdraw', 'POST /functions/v1/fin/count',
  'POST /functions/v1/fin/count/:id/confirm', 'POST /functions/v1/fin/count/:id/reject', 'POST /functions/v1/fin/count/:id/withdraw',
  'POST /functions/v1/fin/exchange', 'POST /functions/v1/fin/expense/:id/amend', 'POST /functions/v1/fin/expense/:id/approve',
  'POST /functions/v1/fin/expense/:id/payment', 'POST /functions/v1/fin/expense/:id/resync', 'POST /functions/v1/fin/handover',
  'POST /functions/v1/fin/handover/:id/confirm', 'POST /functions/v1/fin/handover/:id/reject', 'POST /functions/v1/fin/handover/:id/withdraw',
  'POST /functions/v1/fin/kasa/reverse', 'POST /functions/v1/fin/merkez/allocate', 'POST /functions/v1/fin/transfer',
];

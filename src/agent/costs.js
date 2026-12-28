'use strict';

/**
 * Indian equity DELIVERY (CNC) charges, applied to every simulated trade the agent makes.
 * Statutory rates (STT, stamp duty, exchange and SEBI fees, GST) plus the depository (DP) charge
 * that is taken once per stock on every sell day. Brokerage defaults to zero; set it if yours differs.
 */
const DEFAULT_COSTS = {
  sttPct: 0.001, // 0.1 % on buy and on sell (delivery)
  stampPct: 0.00015, // 0.015 % on buy
  exchPct: 0.0000297, // NSE transaction charge
  sebiPct: 0.000001, // ₹10 per crore
  gstPct: 0.18, // on brokerage + exchange + SEBI fees
  dpPerSell: 21.83, // depository charge per stock per sell day (incl. GST)
  brokeragePct: 0,
  brokerageMax: 0,
};

function brokerage(value, c) {
  if (!c.brokeragePct) return 0;
  const b = value * c.brokeragePct;
  return c.brokerageMax ? Math.min(b, c.brokerageMax) : b;
}

function buyCharges(value, c = DEFAULT_COSTS) {
  if (!(value > 0)) return 0;
  const br = brokerage(value, c);
  const fees = value * (c.exchPct + c.sebiPct);
  return value * (c.sttPct + c.stampPct) + fees + br + (fees + br) * c.gstPct;
}

function sellCharges(value, c = DEFAULT_COSTS) {
  if (!(value > 0)) return 0;
  const br = brokerage(value, c);
  const fees = value * (c.exchPct + c.sebiPct);
  return value * c.sttPct + fees + br + (fees + br) * c.gstPct + c.dpPerSell;
}

module.exports = { DEFAULT_COSTS, buyCharges, sellCharges };

/** A NIFTY 50 ETF (e.g. NIFTYBEES) held for delivery: no STT on the buy, 0.001 % on the sell. */
function etfBuyCharges(value, c = DEFAULT_COSTS) {
  if (!(value > 0)) return 0;
  const fees = value * (c.exchPct + c.sebiPct);
  return value * c.stampPct + fees + fees * c.gstPct;
}
function etfSellCharges(value, c = DEFAULT_COSTS) {
  if (!(value > 0)) return 0;
  const fees = value * (c.exchPct + c.sebiPct);
  return value * 0.00001 + fees + fees * c.gstPct + c.dpPerSell;
}

module.exports.etfBuyCharges = etfBuyCharges;
module.exports.etfSellCharges = etfSellCharges;

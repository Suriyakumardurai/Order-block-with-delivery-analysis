'use strict';

/**
 * Charges for the tactical (same-day and 1-3 day) trades, as the user's broker really bills them.
 * Same-day (MIS): brokerage 0.1 % per order capped at Rs 20, STT 0.025 % on the sell leg, exchange
 * and SEBI fees, stamp 0.003 % on the buy leg, GST 18 % on brokerage + fees. No depository charge.
 * A short sale pays the same set of charges, so one round-trip percentage covers both directions.
 * Delivery (CNC) uses the agent's own cost model (STT both legs, stamp, DP Rs 21.83 per sell).
 */

const { buyCharges, sellCharges } = require('./costs');

const MIS = { brokPct: 0.001, brokCap: 20, sttSell: 0.00025, exch: 0.0000297, sebi: 0.000001, stampBuy: 0.00003, gst: 0.18 };

/** Total round-trip charge in rupees for a same-day trade of `value` rupees (buy and sell the same size). */
function intradayRoundTripCost(value, c = MIS) {
  if (!(value > 0)) return 0;
  const brokerage = 2 * Math.min(value * c.brokPct, c.brokCap);
  const fees = 2 * value * (c.exch + c.sebi);
  return brokerage + fees + (brokerage + fees) * c.gst + value * c.sttSell + value * c.stampBuy;
}

/** The same, as a fraction of the position value (what a return must beat). */
function intradayRoundTripPct(value, c = MIS) {
  return value > 0 ? intradayRoundTripCost(value, c) / value : 0;
}

/** Round-trip charge in rupees for a delivery trade of `value` rupees. */
function deliveryRoundTripCost(value) {
  return buyCharges(value) + sellCharges(value);
}

module.exports = { MIS, intradayRoundTripCost, intradayRoundTripPct, deliveryRoundTripCost };

'use strict';

/**
 * A paper-trading account that runs on the Council's knowledge but with the USER'S money.
 *
 * The brains (stock brain, money brain, memory) belong to the agents and are shared; this account
 * only owns a wallet, its holdings and its own log. Each Friday after the close the Council's
 * opinion (the members' average) is turned into a decision for THIS wallet (its size, its holdings,
 * its charges); on the entry session the picks are bought at the real opening price from the NSE
 * file, with real delivery charges and whole shares; a week later they are valued at the next real
 * open. It never recharges and never skims: it is simply the user's practice money.
 */

const { Agent } = require('./agent');

class PaperAccount {
  /**
   * @param {object} o { cash, F, createdDay, startDecision, status: 'waiting' | 'running' }
   *   startDecision: the first decision week this account follows (it trades that week's picks)
   */
  constructor(o) {
    this.cash0 = o.cash;
    this.createdDay = o.createdDay;
    this.startDecision = o.startDecision;
    this.status = o.status || 'running';
    this.F = o.F;
    this.nextExec = o.startDecision; // next decision to execute at its entry open
    this.lastDecided = o.startDecision - 1;
    this.agent = new Agent({
      id: 'P',
      name: 'Paper',
      seed: 7,
      F: o.F,
      hyper: { frozen: true, hidden: [4, 4], startCapital: o.cash, bustAt: -1, skimAt: Infinity },
    });
    this.agent.startGeneration(o.startDecision, o.createdDay);
  }

  toJSON() {
    return {
      cash0: this.cash0,
      createdDay: this.createdDay,
      startDecision: this.startDecision,
      status: this.status,
      F: this.F,
      nextExec: this.nextExec,
      lastDecided: this.lastDecided,
      agent: this.agent.toJSON(),
    };
  }

  static fromJSON(j) {
    const p = new PaperAccount({ cash: j.cash0, F: j.F, createdDay: j.createdDay, startDecision: j.startDecision, status: j.status });
    p.nextExec = j.nextExec;
    p.lastDecided = j.lastDecided;
    p.agent = Agent.fromJSON(j.agent);
    return p;
  }
}

module.exports = { PaperAccount };

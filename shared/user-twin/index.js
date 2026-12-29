"use strict";

const miner = require("./miner");
const store = require("./store");
const playbook = require("./playbook");
const predictor = require("./predictor");
const evaluator = require("./evaluator");
const hooks = require("./hooks");

module.exports = {
  ...miner,
  ...store,
  ...playbook,
  ...predictor,
  ...evaluator,
  ...hooks,
};

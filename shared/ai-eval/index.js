"use strict";

const rubric = require("./rubric");
const judge = require("./judge");
const acoustic = require("./acoustic");
const report = require("./report");
const runner = require("./runner");

module.exports = {
  ...rubric,
  ...judge,
  ...acoustic,
  ...report,
  ...runner,
};

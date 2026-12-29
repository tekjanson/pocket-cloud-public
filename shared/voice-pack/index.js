"use strict";

const corpus = require("./corpus");
const analyzer = require("./analyzer");
const builder = require("./builder");
const rewriter = require("./rewriter");

module.exports = {
  ...corpus,
  ...analyzer,
  ...builder,
  ...rewriter,
};

"use strict";

const store = require("./store");
const auth = require("./auth");
const crawler = require("./crawler");

module.exports = {
  ...store,
  ...auth,
  ...crawler,
};

'use strict';

const { until, By } = require('selenium-webdriver');

/**
 * Critical happy path: the API call to the real backend resolves and the
 * session list on the landing page fills in.
 */
module.exports = async function eventList(driver, { baseUrl }) {
  await driver.get(baseUrl.replace(/\/$/, '') + '/#/');
  await driver.wait(until.elementLocated(By.css('#sessions-list .session')), 15000);
};

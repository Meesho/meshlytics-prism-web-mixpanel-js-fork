import chai, { expect } from 'chai';
import localStorage from 'localStorage';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

chai.use(sinonChai);

import { RequestBatcher } from '../../src/request-batcher';

const KEY = `fake-retry-key`;
const START_TIME = 100000;
const FLUSH_INTERVAL = 5000;

function stored() {
  return JSON.parse(localStorage.getItem(KEY)) || [];
}

describe(`RequestBatcher enqueue flushAfter`, function() {
  let clock;
  let batcher;

  beforeEach(function() {
    clock = sinon.useFakeTimers(START_TIME);
    localStorage.clear();
    batcher = new RequestBatcher(KEY, {
      libConfig: {
        batch_flush_interval_ms: FLUSH_INTERVAL,
        batch_request_timeout_ms: 90000,
        batch_size: 50,
        batch_autostart: true,
      },
      sendRequestFunc: sinon.spy(),
      storage: localStorage,
      queueType: `events`,
    });
  });

  afterEach(function() {
    clock.restore();
  });

  it(`stamps flushAfter from the configured interval even while backed off`, function() {
    batcher.flushInterval = 10 * 60 * 1000; // simulate max retry backoff
    batcher.enqueue({n: 1});
    expect(stored()[0].flushAfter).to.equal(START_TIME + 2 * FLUSH_INTERVAL);
  });
});

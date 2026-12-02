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

describe(`RequestBatcher retry recovery`, function() {
  let clock;
  let libConfig;
  let batcher;

  beforeEach(function() {
    clock = sinon.useFakeTimers(START_TIME);
    localStorage.clear();
    libConfig = {
      batch_flush_interval_ms: FLUSH_INTERVAL,
      batch_request_timeout_ms: 90000,
      batch_size: 50,
      batch_autostart: true,
    };
    batcher = new RequestBatcher(KEY, {
      libConfig,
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

  describe(`retryNow`, function() {
    it(`cancels a backed-off retry, resets the interval and flushes immediately`, function() {
      batcher.enqueue({n: 1});
      batcher.start();
      expect(batcher.sendRequest).to.have.been.calledOnce;
      batcher.sendRequest.args[0][2]({xhr_req: {status: 503}});   // -> retry in 10s
      expect(batcher.flushInterval).to.equal(2 * FLUSH_INTERVAL);

      batcher.retryNow();
      expect(batcher.sendRequest).to.have.been.calledTwice;
      expect(batcher.flushInterval).to.equal(FLUSH_INTERVAL);

      // the cancelled backoff timer must not fire a duplicate send
      batcher.sendRequest.args[1][2]({xhr_req: {status: 503}});
      clock.tick(2 * FLUSH_INTERVAL - 1);
      expect(batcher.sendRequest).to.have.been.calledTwice;
    });

    it(`does nothing while a request is in flight`, function() {
      batcher.enqueue({n: 1});
      batcher.start();
      batcher.retryNow();
      expect(batcher.sendRequest).to.have.been.calledOnce;
    });

    it(`does nothing when stopped`, function() {
      batcher.enqueue({n: 1});
      batcher.stop();
      batcher.retryNow();
      expect(batcher.sendRequest).not.to.have.been.called;
    });
  });
});

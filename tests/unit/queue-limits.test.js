import chai, { expect } from 'chai';
import localStorage from 'localStorage';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

chai.use(sinonChai);

import { RequestQueue } from '../../src/request-queue';
import { RequestBatcher } from '../../src/request-batcher';

const KEY = `fake-limits-key`;
const START_TIME = 100000;
const FLUSH_INTERVAL = 5000;
const HOUR = 60 * 60 * 1000;

function stored() {
  return JSON.parse(localStorage.getItem(KEY)) || [];
}

describe(`RequestQueue bounds`, function() {
  let clock;

  beforeEach(function() {
    clock = sinon.useFakeTimers(START_TIME);
    localStorage.clear();
  });

  afterEach(function() {
    clock.restore();
  });

  it(`stamps enqueuedAt on new entries`, function() {
    const queue = new RequestQueue(KEY, {storage: localStorage});
    queue.enqueue({n: 1}, FLUSH_INTERVAL);
    expect(stored()[0].enqueuedAt).to.equal(START_TIME);
  });

  it(`does nothing when no limits are configured`, function() {
    const queue = new RequestQueue(KEY, {storage: localStorage});
    for (let i = 0; i < 20; i++) {
      queue.enqueue({n: i}, FLUSH_INTERVAL);
    }
    expect(stored()).to.have.lengthOf(20);
  });

  it(`drops the oldest items beyond maxItems and reports QUEUE_OVERFLOW`, function() {
    const onItemsDropped = sinon.spy();
    const queue = new RequestQueue(KEY, {storage: localStorage, maxItems: 5, onItemsDropped});
    for (let i = 0; i < 8; i++) {
      queue.enqueue({n: i}, FLUSH_INTERVAL);
    }
    expect(stored().map((item) => item.payload.n)).to.deep.equal([3, 4, 5, 6, 7]);
    expect(queue.memQueue.map((item) => item.payload.n)).to.deep.equal([3, 4, 5, 6, 7]);
    expect(onItemsDropped).to.have.been.calledThrice;
    expect(onItemsDropped).to.always.have.been.calledWith(1, `QUEUE_OVERFLOW`);
  });

  it(`trims an already-oversized persisted queue on the next enqueue`, function() {
    const existing = [];
    for (let i = 0; i < 50; i++) {
      existing.push({id: `old${i}`, flushAfter: START_TIME, enqueuedAt: START_TIME, payload: {n: i}});
    }
    localStorage.setItem(KEY, JSON.stringify(existing));
    const onItemsDropped = sinon.spy();
    const queue = new RequestQueue(KEY, {storage: localStorage, maxItems: 10, onItemsDropped});
    queue.enqueue({n: `new`}, FLUSH_INTERVAL);
    const items = stored();
    expect(items).to.have.lengthOf(10);
    expect(items[0].id).to.equal(`old41`);
    expect(items[9].payload).to.deep.equal({n: `new`});
    expect(onItemsDropped).to.have.been.calledOnceWith(41, `QUEUE_OVERFLOW`);
  });

  it(`drops items older than maxAgeMS and reports QUEUE_EXPIRED`, function() {
    localStorage.setItem(KEY, JSON.stringify([
      {id: `stale`, flushAfter: START_TIME + 10000, enqueuedAt: START_TIME, payload: {n: `stale`}},
      // legacy entry without enqueuedAt: age is taken from flushAfter
      {id: `legacy-stale`, flushAfter: START_TIME + 10000, payload: {n: `legacy-stale`}},
      {id: `fresh`, flushAfter: START_TIME + 3 * HOUR, enqueuedAt: START_TIME + 3 * HOUR, payload: {n: `fresh`}},
    ]));
    clock.tick(4 * HOUR);
    const onItemsDropped = sinon.spy();
    const queue = new RequestQueue(KEY, {storage: localStorage, maxAgeMS: 2 * HOUR, onItemsDropped});
    queue.enqueue({n: `new`}, FLUSH_INTERVAL);
    expect(stored().map((item) => item.payload.n)).to.deep.equal([`fresh`, `new`]);
    expect(onItemsDropped).to.have.been.calledOnceWith(2, `QUEUE_EXPIRED`);
  });
});

describe(`RequestBatcher queue bounds and retry`, function() {
  let clock;
  let libConfig;
  let batcher;
  let deliveryMetricsReporter;

  beforeEach(function() {
    clock = sinon.useFakeTimers(START_TIME);
    localStorage.clear();
    libConfig = {
      batch_flush_interval_ms: FLUSH_INTERVAL,
      batch_request_timeout_ms: 90000,
      batch_size: 50,
      batch_autostart: true,
      batch_queue_max_items: 3,
      batch_queue_max_age_ms: 24 * HOUR,
    };
    deliveryMetricsReporter = sinon.spy();
    batcher = new RequestBatcher(KEY, {
      libConfig,
      sendRequestFunc: sinon.spy(),
      storage: localStorage,
      queueType: `events`,
      deliveryMetricsReporter,
    });
  });

  afterEach(function() {
    clock.restore();
  });

  it(`passes queue limits from libConfig and reports drops as delivery metrics`, function() {
    for (let i = 0; i < 5; i++) {
      batcher.enqueue({n: i});
    }
    expect(stored()).to.have.lengthOf(3);
    expect(deliveryMetricsReporter).to.have.been.calledWith(
      {type: `drop`, count: 1, reason: `QUEUE_OVERFLOW`, status: undefined, queue: `events`}
    );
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

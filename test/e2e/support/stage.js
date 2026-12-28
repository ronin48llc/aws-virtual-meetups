'use strict';

/**
 * A fake IVS stage and solid-colour camera/screen sources, for tests that
 * check what is visible on the video stage. The app's own compositor and
 * layout run for real. Call after installSdkDoubles().
 */
async function installSources(page) {
  await page.addInitScript(() => {
    const solid = (color, w, h) => {
      const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
      const ctx = canvas.getContext('2d');
      const draw = () => { ctx.fillStyle = color; ctx.fillRect(0, 0, w, h); };
      draw();
      setInterval(draw, 50); // captureStream only emits frames when drawn to
      return canvas.captureStream(20);
    };
    const media = navigator.mediaDevices;
    const real = media.getUserMedia.bind(media);
    media.getUserMedia = async (c) => (c.video && !c.audio ? solid('rgb(0,200,0)', 640, 480) : real(c));
    media.getDisplayMedia = async () => solid('rgb(0,0,220)', 1920, 800);

    // Like the SDK: reports the local participant's streams, compared by identity.
    let count = 0;
    window.IVSBroadcastClient.LocalStageStream = function (track) { this.mediaStreamTrack = track; };
    window.IVSBroadcastClient.Stage = class {
      constructor(token, strategy) {
        Object.assign(this, { strategy, handlers: {}, streams: [], me: { id: 'me' + (++count), isLocal: true } });
        window.testStage = this;
      }
      on(name, fn) { (this.handlers[name] = this.handlers[name] || []).push(fn); }
      emit(name, ...args) { (this.handlers[name] || []).forEach((fn) => fn(...args)); }
      async join() { this.emit('STAGE_CONNECTION_STATE_CHANGED', 'connected'); this.refreshStrategy(); }
      leave() { this.emit('STAGE_PARTICIPANT_LEFT', this.me); }
      /** Someone else on stage. Returns nothing; use remoteLeaves/remoteSwapsAudio with the same id. */
      remoteJoins(id, role, color) {
        const streams = [{ mediaStreamTrack: solid(color, 1280, 720).getVideoTracks()[0] }];
        this.emit('STAGE_PARTICIPANT_STREAMS_ADDED', { id, isLocal: false, attributes: { role } }, streams);
      }
      remoteLeaves(id) { this.emit('STAGE_PARTICIPANT_LEFT', { id, isLocal: false }); }
      remoteSwapsAudio(id) {
        const audio = [{ mediaStreamTrack: { kind: 'audio' } }];
        this.emit('STAGE_PARTICIPANT_STREAMS_REMOVED', { id, isLocal: false }, audio);
      }
      refreshStrategy() {
        const next = this.strategy.stageStreamsToPublish();
        const gone = this.streams.filter((s) => !next.includes(s));
        const added = next.filter((s) => !this.streams.includes(s));
        this.streams = next;
        if (gone.length) this.emit('STAGE_PARTICIPANT_STREAMS_REMOVED', this.me, gone);
        if (added.length) this.emit('STAGE_PARTICIPANT_STREAMS_ADDED', this.me, added);
      }
    };
  });
}

/** Colour the presenter sees at a point of the 1280x720 stage picture. */
async function seenAt(page, [x, y]) {
  const box = await page.locator('#stage-video-container').boundingBox();
  const scale = Math.min(box.width / 1280, box.height / 720);
  return colorAt(page,
    box.x + (box.width - 1280 * scale) / 2 + x * scale,
    box.y + (box.height - 720 * scale) / 2 + y * scale);
}

/** Colour on screen at a point of the viewport. */
async function colorAt(page, x, y) {
  const shot = await page.screenshot({ clip: { x, y, width: 2, height: 2 } });
  return page.evaluate(async (b64) => {
    const image = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
    const ctx = new OffscreenCanvas(2, 2).getContext('2d');
    ctx.drawImage(image, 0, 0);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    if (g > 120 && r < 90 && b < 90) return 'green';
    if (b > 120 && r < 90 && g < 90) return 'blue';
    if (r > 120 && g < 90 && b < 90) return 'red';
    return `rgb(${r},${g},${b})`;
  }, shot.toString('base64'));
}

module.exports = { installSources, seenAt, colorAt };

/**
 * Stage Layout — arranges the videos of everyone on stage, for the signed-in
 * live page and the guest view.
 *
 * One person fills the stage. With more, the presenter gets the large spot,
 * so a shared screen stays readable, and the others line up beside it (below
 * it on phones). If the presenter has no video, everyone gets equal space.
 * The sizes are in styles.css under "Video stage".
 */
const StageLayout = (() => {
  /**
   * Put a video on the stage.
   * @param {HTMLElement} container
   * @param {HTMLVideoElement} videoEl
   * @param {boolean} isPresenter
   */
  function add(container, videoEl, isPresenter) {
    let tiles = container.querySelector('.stage-tiles');
    if (!tiles) {
      tiles = document.createElement('div');
      tiles.className = 'stage-tiles';
      container.appendChild(tiles);
    }
    videoEl.classList.toggle('stage-tiles__presenter', isPresenter);
    tiles.appendChild(videoEl);
    update(container);
  }

  /**
   * Re-arrange after a video was removed.
   * @param {HTMLElement|null} container
   */
  function update(container) {
    const tiles = container && container.querySelector('.stage-tiles');
    if (!tiles) return;
    const count = tiles.querySelectorAll('video').length;
    const hasPresenter = !!tiles.querySelector('.stage-tiles__presenter');
    if (count < 2) {
      tiles.dataset.layout = 'single';
    } else {
      tiles.dataset.layout = hasPresenter ? 'presenter' : 'equal';
    }
    tiles.style.setProperty('--others', hasPresenter ? count - 1 : count);
    tiles.style.setProperty('--columns', Math.ceil(Math.sqrt(count)));
  }

  return { add, update };
})();

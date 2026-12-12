// Playwright serializes each callback independently into the renderer.
function waitForHostsSnapshot(revision) {
  return new Promise((resolve, reject) => {
    const off = window.desktop.subscribeView("hosts", {}, (snapshot) => {
      if (snapshot.error) {
        off();
        reject(new Error(`Hosts snapshot: ${snapshot.error}`));
      } else if (snapshot.data.viewRevision >= revision) {
        off();
        resolve(snapshot);
      }
    });
  });
}

async function measureSettingsPushes(values) {
  let observed;
  let wake = () => {};
  const off = window.desktop.subscribeView("settings", {}, (snapshot) => {
    observed = snapshot;
    wake();
  });
  async function waitForValue(value) {
    while (
      !observed?.data ||
      (value !== undefined && observed.data.settings.showNestedRepositoryNames !== value)
    ) {
      if (observed?.error) throw new Error(`Settings snapshot: ${observed.error}`);
      await new Promise((resolve) => {
        wake = resolve;
      });
    }
  }
  try {
    await waitForValue();
    const samples = [];
    for (const value of values) {
      const start = performance.now();
      await window.desktop.saveSetup({ showNestedRepositoryNames: value });
      await waitForValue(value);
      samples.push(performance.now() - start);
    }
    return samples;
  } finally {
    off();
  }
}

module.exports = { waitForHostsSnapshot, measureSettingsPushes };

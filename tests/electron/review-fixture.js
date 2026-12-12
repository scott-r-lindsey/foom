// Review agents never change the checkout identity, branch, HEAD or origin.
// Sample those real Git facts once per requested refresh while the fake gh
// answers its serial auth, GraphQL and Actions calls. Never reuse a PR result.
function reviewFixtureInspection(inspect, repository) {
  const samples = new WeakMap();
  return async function (entry, orchestrator) {
    const { refresh, sampledRefresh } = entry;
    if (
      !orchestrator ||
      entry.repository !== repository ||
      entry.remoteCheckout ||
      sampledRefresh < 0 ||
      sampledRefresh === refresh
    )
      return inspect.call(this, entry, orchestrator);

    const sample = samples.get(entry);
    if (sample?.refresh === refresh && sample.head === entry.inspectedHead) return sample.remote;

    const remote = await inspect.call(this, entry, orchestrator);
    if (remote && entry.inspectedHead && entry.refresh === refresh)
      samples.set(entry, { refresh, remote, head: entry.inspectedHead });
    return remote;
  };
}

module.exports = { reviewFixtureInspection };

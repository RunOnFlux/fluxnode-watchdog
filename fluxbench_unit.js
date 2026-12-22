/**
 * The fluxbenchd@<account>.service instance enabled on a legacy node.
 *
 * The fluxbench package runs fluxbenchd there as the instance of its template
 * for the account zelcash.service runs fluxd as, and enables it. Without an
 * enabled instance fluxd starts fluxbenchd inside its own service. systemctl
 * expands the pattern over loaded units, and an enabled instance is loaded as a
 * dependency of the targets that want it; an instance that is loaded and not
 * enabled is not the node's.
 *
 * @param {{stdout?: string}} result - `systemctl show -p Id -p UnitFileState 'fluxbenchd@*.service'`
 *   output: the two properties of each unit, a blank line between units.
 * @returns {string} The instance's unit name, or '' where none is enabled.
 */
function enabledFluxbenchInstance({ stdout = '' } = {}) {
  for (const unit of stdout.split(/\n\s*\n/)) {
    const id = /^Id=(fluxbenchd@.+\.service)$/m.exec(unit);
    if (id && /^UnitFileState=enabled$/m.test(unit)) return id[1];
  }
  return '';
}

module.exports = { enabledFluxbenchInstance };

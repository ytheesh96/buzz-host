// Host Sharing (retired): sharing a machine moved to Buzz's Machines page.
//
// Buzz now draws one Share dialog per machine on its Machines page and reads
// and writes it through the Self-hosted type's `machineSharing`
// (plugin/src/machine-share.js), so this plugin no longer adds a Settings card.
// It stays loadable, contributing nothing, so builds and installs that still
// list it keep working.

export const inject = [];

export function apply() {}

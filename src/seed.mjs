// Planning for the workload importer: split a list of library modules into small pull requests.
export function planBatches(names, size = 2, limit = Infinity) {
  const batches = [];
  const sorted = [...names].sort((a, b) => a.localeCompare(b));
  for (let index = 0; index < sorted.length && batches.length < limit; index += size) {
    const modules = sorted.slice(index, index + size);
    batches.push({ branch: `import/${modules[0]}`, title: `Import ${modules.join(", ")} from just`, modules });
  }
  return batches;
}

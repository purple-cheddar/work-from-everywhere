// Parses `<command> --name value --flag` for the plugin's scripts.
//
// Options named in `flags` take no value. Every other option takes the next argument as its value,
// even one that starts with --, so a remark such as "--force was rejected" is kept instead of being
// read as another option.
export function parseArgs(argv, flags = []) {
  const [command, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--')) throw new Error(`Unexpected argument: ${rest[i]}`);
    const name = rest[i].slice(2);
    if (flags.includes(name)) {
      opts[name] = true;
      continue;
    }
    if (i + 1 >= rest.length) throw new Error(`--${name} needs a value`);
    opts[name] = rest[++i];
  }
  return { command, opts };
}

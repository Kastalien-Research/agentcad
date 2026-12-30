// Guest only. Also serialized into the short-lived observation process.
// No package manager, cache discovery, installer or policy in this account.
export function linkPackages(fs, cwd, modules, resume = false) {
  if (!modules) return;
  const fail = () => { throw new Error("Expected the approved read-only dependency tree."); };
  if (!/^\/private\/tmp\/uc-packages-[A-Za-z0-9]{6}\/node_modules$/.test(modules)) fail();
  const file = cwd + "/node_modules";
  const previous = fs.lstatSync(file, { throwIfNoEntry: false });
  // Reuse an identical interrupted turn's link. Preserve all other files.
  if (!previous) fs.symlinkSync(modules, file, "dir");
  else if (!resume || !previous.isSymbolicLink() || fs.readlinkSync(file) !== modules) fail();
  function identity() {
    const s = fs.lstatSync(file, { bigint: true });
    if (!s.isSymbolicLink() || fs.readlinkSync(file) !== modules || fs.realpathSync(file) !== modules) fail();
    fs.accessSync(file, fs.constants.R_OK | fs.constants.X_OK);
    try { fs.accessSync(file, fs.constants.W_OK); }
    catch (error) {
      if (["EACCES", "EPERM", "EROFS"].includes(error.code)) return [s.dev, s.ino, s.ctimeNs].join(":");
      throw error;
    }
    fail();
  }
  const expected = identity();
  return function check(remove = false) {
    if (expected !== identity()) fail();
    if (remove) fs.unlinkSync(file);
  };
}

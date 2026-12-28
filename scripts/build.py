#!/usr/bin/env python3
"""Builds the engine for each platform and gathers what ships beside it: DuckDB's
prebuilt library and its SQLite and Excel extensions. DuckDB itself is never compiled.

    scripts/build.py all              release builds of every target into the scratch folder
    scripts/build.py win32-x64        one target
    scripts/build.py --dev            a debug build for this machine, installed into extension/
"""
import argparse
import gzip
import hashlib
import json
import os
import pathlib
import platform
import shutil
import subprocess
import sys
import tarfile
import urllib.request
from dataclasses import dataclass

ROOT = pathlib.Path(__file__).resolve().parents[1]
ENGINE = ROOT / 'engine'
EXTENSION = ROOT / 'extension'
DUCKDB = 'v2.0.1'
TOOLCHAIN = {'rust': '1.98.0', 'zig': '0.16.0', 'cargo-zigbuild': '0.23.4'}
EXTENSIONS = ['sqlite_scanner', 'excel']
DOWNLOADS = pathlib.Path.home() / '.cache' / 'qdf-release' / 'downloads'


@dataclass(frozen=True)
class Target:
    rust: str
    archive: str
    library: str
    platform: str

    @property
    def executable(self) -> str:
        return 'qdf-engine.exe' if 'windows' in self.rust else 'qdf-engine'


TARGETS = {
    # glibc 2.25 is the newest version DuckDB's own Linux library needs
    'linux-x64': Target('x86_64-unknown-linux-gnu.2.25', 'duckdb-shared-libs-linux-amd64.tar.gz', 'libduckdb.so', 'linux_amd64'),
    'linux-arm64': Target('aarch64-unknown-linux-gnu.2.25', 'duckdb-shared-libs-linux-arm64.tar.gz', 'libduckdb.so', 'linux_arm64'),
    'darwin-x64': Target('x86_64-apple-darwin', 'duckdb-shared-libs-osx-amd64.tar.gz', 'libduckdb.dylib', 'osx_amd64'),
    'darwin-arm64': Target('aarch64-apple-darwin', 'duckdb-shared-libs-osx-arm64.tar.gz', 'libduckdb.dylib', 'osx_arm64'),
    'win32-x64': Target('x86_64-pc-windows-gnu', 'duckdb-shared-libs-windows-amd64.tar.gz', 'duckdb.dll', 'windows_amd64'),
    'win32-arm64': Target('aarch64-pc-windows-gnullvm', 'duckdb-shared-libs-windows-arm64.tar.gz', 'duckdb.dll', 'windows_arm64'),
}

# Checked on every build; a change upstream stops the build instead of shipping something new
SHA256 = {
    'duckdb-shared-libs-linux-amd64.tar.gz': 'e25502612fed533a243b61f23a2a574daad030e7e88906222a5f0ab30d06769e',
    'duckdb-shared-libs-linux-arm64.tar.gz': '811e8b4d0226f5e531f583aadc798070ffb33b350e3823be563a2ebeb2c68593',
    'duckdb-shared-libs-osx-amd64.tar.gz': 'e12f174ef01575590ec6e27a5d475308680a9e15292691623d9848c0fc5a9ba8',
    'duckdb-shared-libs-osx-arm64.tar.gz': 'd71e4800350f1135bc3f80a2e5cbcc01e199ca03759edf5a376db308b514b341',
    'duckdb-shared-libs-windows-amd64.tar.gz': 'd51f23831423b82418ee1d5bae324484f9fbe4a2c2424fa5b6be3392453c62ce',
    'duckdb-shared-libs-windows-arm64.tar.gz': '8b5a2b23f78f96bcf8b22204629f02f6b49e08383717338c6b5f951874d1f09e',
    'linux_amd64-excel.duckdb_extension.gz': 'd4506dfb3e737625a26e8c83da66916801c3f962729cf7736ed0b5603ff5283d',
    'linux_amd64-sqlite_scanner.duckdb_extension.gz': '20f413e16c630fc20c3317877babcd43affaf0c80d6808f96919f29dcd924a3c',
    'linux_arm64-excel.duckdb_extension.gz': 'b356be75abe1073f091d9f95ac944615ed942992618711155c4153b67d11a275',
    'linux_arm64-sqlite_scanner.duckdb_extension.gz': '2f9dfc6bdb5d444c0dddd79a069e37eb9b3f3007119af07d84d74f9f33b905ce',
    'osx_amd64-excel.duckdb_extension.gz': '022c22d255ab0a07b019b001088ebcae8496be0d2af92145b40d529df476a373',
    'osx_amd64-sqlite_scanner.duckdb_extension.gz': 'cf9829d03f84e23231a6aa8b34c65caf486734b43e6356780e6b2e517e7d4f94',
    'osx_arm64-excel.duckdb_extension.gz': '063caee65b4e4347e84deb1f701cb3334935610eedc2ca3e531a06bba182e5f4',
    'osx_arm64-sqlite_scanner.duckdb_extension.gz': '6cd6e6971755bd5f3dcd72b0e6b4334f4d54895c4c0f888f7b92c75c06a23e07',
    'windows_amd64-excel.duckdb_extension.gz': '6cd110ca05b5192e42e7faca4e94aec517befac782af5c8a5823661943b68b9d',
    'windows_amd64-sqlite_scanner.duckdb_extension.gz': '3be59ae31cd2733694004fc2d3e8f04f74fb70c5de7c274849f5256509b86597',
    'windows_arm64-excel.duckdb_extension.gz': '3b39ff400f8f2038db0757c7024f98c78a5d93d56846d75721ed04156110a5e0',
    'windows_arm64-sqlite_scanner.duckdb_extension.gz': '1fcadcba1ab86f61b8a5196beadf88c2b8f29b9dd19c680be8ea2e4b6b4d8cf9',
}

# chrono (via arrow) links CoreFoundation for local time zones, which the engine never
# uses. Without an Apple SDK the linker only needs these symbols listed; every Mac has
# the real framework at run time.
CORE_FOUNDATION_STUB = """--- !tapi-tbd
tbd-version: 4
targets: [ x86_64-macos, arm64-macos ]
install-name: '/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation'
current-version: 1971
exports:
  - targets: [ x86_64-macos, arm64-macos ]
    symbols: [ _CFRelease, _CFStringGetBytes, _CFStringGetCStringPtr, _CFStringGetLength,
               _CFTimeZoneCopySystem, _CFTimeZoneGetName, _CFTimeZoneResetSystem ]
...
"""

# What `file` must report for each package's executable and library
FILE_KINDS = {
    'linux-x64': ['ELF', 'x86-64'], 'linux-arm64': ['ELF', 'aarch64'],
    'darwin-x64': ['Mach-O', 'x86_64'], 'darwin-arm64': ['Mach-O', 'arm64'],
    'win32-x64': ['PE32+', 'x86-64'], 'win32-arm64': ['PE32+', 'ARM64'],
}


def sha256(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run(*args, **kwargs) -> str:
    return subprocess.check_output(args, text=True, **kwargs).strip()


def download(name: str, url: str) -> pathlib.Path:
    """A pinned download, cached between builds"""
    DOWNLOADS.mkdir(parents=True, exist_ok=True)
    path = DOWNLOADS / f'{DUCKDB}-{name}'
    if not path.exists():
        print(f'Downloading {url}', flush=True)
        partial = path.with_suffix(path.suffix + '.part')
        with urllib.request.urlopen(url) as response, partial.open('wb') as out:
            shutil.copyfileobj(response, out)
        partial.rename(path)
    if sha256(path) != SHA256[name]:
        path.unlink()
        sys.exit(f'{name} does not match its pinned checksum; it was deleted, check upstream before retrying')
    return path


def library(target: Target, into: pathlib.Path) -> pathlib.Path:
    """DuckDB's prebuilt library for a target, plus the headers the Rust crate links with"""
    archive = download(target.archive, f'https://github.com/duckdb/duckdb/releases/download/{DUCKDB}/{target.archive}')
    into.mkdir(parents=True, exist_ok=True)
    with tarfile.open(archive) as tar:
        for member in tar.getnames():
            if member.endswith(('.h', '.lib')) or member == target.library:
                tar.extract(member, into, filter='data')
    return into / target.library


def extensions(target: Target, into: pathlib.Path) -> list[pathlib.Path]:
    """The bundled DuckDB extensions, laid out the way DuckDB's extension_directory expects"""
    folder = into / DUCKDB / target.platform
    folder.mkdir(parents=True, exist_ok=True)
    out = []
    for name in EXTENSIONS:
        archive = download(f'{target.platform}-{name}.duckdb_extension.gz',
                           f'https://extensions.duckdb.org/{DUCKDB}/{target.platform}/{name}.duckdb_extension.gz')
        path = folder / f'{name}.duckdb_extension'
        with gzip.open(archive) as src, path.open('wb') as dst:
            shutil.copyfileobj(src, dst)
        out.append(path)
    return out


def check_kind(path: pathlib.Path, vsix_target: str):
    description = run('file', '-b', str(path))
    if not all(word.lower() in description.lower() for word in FILE_KINDS[vsix_target]):
        raise RuntimeError(f'{path.name} is not a {vsix_target} binary: {description}')


def toolchain() -> dict:
    versions = {
        'rust': run('rustc', '--version', cwd=ENGINE),
        'zig': run('zig', 'version'),
        'cargo-zigbuild': run('cargo-zigbuild', '--version'),
    }
    for key, expected in TOOLCHAIN.items():
        if expected not in versions[key]:
            sys.exit(f'{key}: expected {expected}, found {versions[key]}')
    return versions


def build_target(vsix_target: str, scratch: pathlib.Path, versions: dict, jobs: str):
    target = TARGETS[vsix_target]
    artifact = scratch / 'artifacts' / vsix_target
    shutil.rmtree(artifact, ignore_errors=True)
    lib_dir = scratch / 'libduckdb' / vsix_target
    lib = library(target, lib_dir)

    rust_target = target.rust
    env = dict(os.environ, CARGO_TARGET_DIR=str(scratch / 'intermediates'), CARGO_BUILD_JOBS=jobs,
               DUCKDB_LIB_DIR=str(lib_dir), DUCKDB_INCLUDE_DIR=str(lib_dir),
               ZIG_GLOBAL_CACHE_DIR=str(scratch / 'zig-cache'), CARGO_ZIGBUILD_CACHE_DIR=str(scratch / 'zigbuild-cache'))
    if 'apple' in rust_target:
        frameworks = scratch / 'macos-stubs'
        (frameworks / 'CoreFoundation.framework').mkdir(parents=True, exist_ok=True)
        (frameworks / 'CoreFoundation.framework' / 'CoreFoundation.tbd').write_text(CORE_FOUNDATION_STUB)
        env[f'CARGO_TARGET_{rust_target.upper().replace("-", "_")}_RUSTFLAGS'] = f'-C link-arg=-F{frameworks}'

    log = scratch / f'{vsix_target}.log'
    print(f'Building {vsix_target}; log: {log}', flush=True)
    with log.open('w') as stream:
        result = subprocess.run(['cargo', 'zigbuild', '--locked', '--release', '--target', rust_target],
                                cwd=ENGINE, env=env, stdout=stream, stderr=subprocess.STDOUT)
    if result.returncode:
        sys.exit(f'Build failed: {vsix_target}; see {log}')

    bin_dir = artifact / 'bin'
    bin_dir.mkdir(parents=True)
    built = scratch / 'intermediates' / rust_target.split('.')[0] / 'release' / target.executable
    shutil.copy2(built, bin_dir / target.executable)
    shutil.copy2(lib, bin_dir / target.library)
    exts = extensions(target, artifact / 'extensions')
    for path in [bin_dir / target.executable, bin_dir / target.library]:
        check_kind(path, vsix_target)

    files = {str(p.relative_to(artifact)): sha256(p) for p in [bin_dir / target.executable, bin_dir / target.library, *exts]}
    commit = run('git', 'rev-parse', 'HEAD', cwd=ROOT)
    info = {
        'vsix_target': vsix_target,
        'target': rust_target,
        'version': json.loads((EXTENSION / 'package.json').read_text())['version'],
        'duckdb': DUCKDB,
        'commit': commit,
        'dirty': bool(run('git', 'status', '--porcelain', cwd=ROOT)),
        'source_sha256': source_hash(),
        'toolchain': versions,
        'files': files,
    }
    (artifact / 'build.json').write_text(json.dumps(info, indent=2) + '\n')
    size = sum((artifact / f).stat().st_size for f in files)
    print(f'Built {vsix_target}: {size / 1048576:.1f} MB', flush=True)


def source_hash() -> str:
    digest = hashlib.sha256()
    for path in sorted([*ENGINE.glob('src/**/*.rs'), ENGINE / 'Cargo.toml', ENGINE / 'Cargo.lock', ENGINE / '.cargo' / 'config.toml']):
        digest.update(str(path.relative_to(ROOT)).encode())
        digest.update(path.read_bytes())
    return digest.hexdigest()


def dev_build():
    """Builds for this machine and installs the engine where a development VS Code finds it"""
    host = {('Linux', 'x86_64'): 'linux-x64', ('Linux', 'aarch64'): 'linux-arm64'}.get((platform.system(), platform.machine()))
    if not host:
        sys.exit('--dev supports Linux hosts; other platforms use the packaged builds')
    target = TARGETS[host]
    scratch = pathlib.Path.home() / '.cache' / 'qdf-release' / 'dev'
    lib_dir = scratch / 'libduckdb'
    lib = library(target, lib_dir)
    env = dict(os.environ, DUCKDB_LIB_DIR=str(lib_dir), DUCKDB_INCLUDE_DIR=str(lib_dir))
    subprocess.run(['cargo', 'build'], cwd=ENGINE, env=env, check=True)
    bin_dir = EXTENSION / 'bin'
    shutil.rmtree(bin_dir, ignore_errors=True)
    bin_dir.mkdir()
    shutil.copy2(ENGINE / 'target' / 'debug' / target.executable, bin_dir / target.executable)
    shutil.copy2(lib, bin_dir / target.library)
    shutil.rmtree(EXTENSION / 'extensions', ignore_errors=True)
    extensions(target, EXTENSION / 'extensions')
    print(f'Installed a debug engine for {host} into {bin_dir}')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('target', nargs='?', choices=[*TARGETS, 'all'])
    parser.add_argument('--dev', action='store_true', help='debug build for this machine, installed into extension/')
    parser.add_argument('--scratch', type=pathlib.Path, default=pathlib.Path.home() / '.cache' / 'qdf-release')
    parser.add_argument('--jobs', default='4')
    args = parser.parse_args()
    if args.dev:
        dev_build()
        return
    if not args.target:
        parser.error('choose a target, all, or --dev')
    versions = toolchain()
    scratch = args.scratch.resolve()
    for vsix_target in TARGETS:
        if args.target in ('all', vsix_target):
            build_target(vsix_target, scratch, versions, args.jobs)


if __name__ == '__main__':
    main()

/**
 * Blender builds VideoStudio downloads when a production first asks for Blender.
 * Written by scripts/update-video-studio-blender.mjs from blender.org's own sha256 lists;
 * edit the pinned versions there, not here. A download from any source must match the
 * size and sha256 below.
 */

export interface BlenderBuild {
  version: string;
  file: string;
  bytes: number;
  sha256: string;
  /** Mirrors that served the same size at the same path when this was written. */
  mirrors: readonly string[];
}

export const BLENDER_OFFICIAL_SOURCE = "https://download.blender.org/release";

export const BLENDER_BUILDS: Readonly<Record<string, BlenderBuild>> = {
  'darwin-arm64': {
    version: '5.3.1',
    file: 'blender-5.3.1-macos-arm64.dmg',
    bytes: 359925342,
    sha256: '06033f8b57a87dc29cd93ad0046cb9b8aabfdcc7f03414bf31d652670da7288f',
    mirrors: [
      'https://mirrors.tuna.tsinghua.edu.cn/blender/release',
      'https://mirrors.nju.edu.cn/blender/release',
      'https://mirrors.aliyun.com/blender/release'
    ]
  },
  'darwin-x64': {
    version: '4.5.17',
    file: 'blender-4.5.17-macos-x64.dmg',
    bytes: 339778015,
    sha256: '52aacbe2adcde47d49634e48ae8097eab740a5522fb2c5ab76721753cb92cbba',
    mirrors: [
      'https://mirrors.tuna.tsinghua.edu.cn/blender/release',
      'https://mirrors.nju.edu.cn/blender/release',
      'https://mirrors.aliyun.com/blender/release'
    ]
  },
  'win32-x64': {
    version: '5.3.1',
    file: 'blender-5.3.1-windows-x64.zip',
    bytes: 425321584,
    sha256: '7545c1e6e505297e8ba63d2cd6939daeba6c90c91946a8f6b7ef741e334b8005',
    mirrors: [
      'https://mirrors.tuna.tsinghua.edu.cn/blender/release',
      'https://mirrors.nju.edu.cn/blender/release',
      'https://mirrors.aliyun.com/blender/release'
    ]
  },
  'win32-arm64': {
    version: '5.3.1',
    file: 'blender-5.3.1-windows-arm64.zip',
    bytes: 302497994,
    sha256: '0519b2b280885396e6a509defa1262b43216243bc89a10c0b6c0c6959a61fbc2',
    mirrors: [
      'https://mirrors.tuna.tsinghua.edu.cn/blender/release',
      'https://mirrors.nju.edu.cn/blender/release',
      'https://mirrors.aliyun.com/blender/release'
    ]
  }
};

/** blender.org/<series>/<file> and the same path on each mirror, official first. */
export function blenderBuildUrls(build: BlenderBuild): string[] {
  const series = `Blender${build.version.split('.').slice(0, 2).join('.')}`;
  return [BLENDER_OFFICIAL_SOURCE, ...build.mirrors].map((root) => `${root}/${series}/${build.file}`);
}

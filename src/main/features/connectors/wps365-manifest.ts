export const WPS365_VERSION = '0.3.6';
export const WPS365_EXECUTABLE = 'wps365-cli';
export const WPS365_PROVIDER = 'wps365';

const assets = {
  'darwin-arm64': {
    archive: 'wps365-cli-aarch64-apple-darwin.tar.gz',
    archiveSha256: '2605dab1a208327e3fc3b739d589c878ad17c7a22a133dd26171e76c6f81c08f',
    executableSha256: '17cb299375dff9be5128919e967c3299226141b8ebb80f0f00fda91631cd8dc4',
  },
  'darwin-x64': {
    archive: 'wps365-cli-x86_64-apple-darwin.tar.gz',
    archiveSha256: 'd7c63d3e59446bf0a27361282a7751a818791752bcb8c9b478cb937ff8216f33',
    executableSha256: '1203917a7afb61f5d2e991b0923ba0397e349dfc1a21cc282fd6d0a729d188e5',
  },
  'win32-arm64': {
    archive: 'wps365-cli-aarch64-pc-windows-gnu.zip',
    archiveSha256: 'b56da4954b60c2b66c649e3a8b206b59d05acadd6437bb04e31ad44b4a329431',
    executableSha256: '5e5f8bd85008715034bbc2fe31fc1093c1ba354df5bf9f7ef954ac6a93be8e4b',
  },
  'win32-x64': {
    archive: 'wps365-cli-x86_64-pc-windows-gnu.zip',
    archiveSha256: 'a7837beef2a8cfc237861f553958d4f38cf61784aa675dd524b9cdbc6020e11d',
    executableSha256: '3101418971f65e3bbbe212d2847c5e4f7e34671926b979451f0638185d7e860a',
  },
} as const;

export function wps365NativeAsset(platform = process.platform, architecture = process.arch) {
  const key = `${platform}-${architecture}`;
  return Object.hasOwn(assets, key) ? assets[key as keyof typeof assets] : undefined;
}

import { userRemoteConfigFile } from '../../src/main/paths';

/** Seed the same local catalog cache that the provider will read. */
export function modelCatalogFixtureFile(uid: string): string {
  return userRemoteConfigFile(uid);
}

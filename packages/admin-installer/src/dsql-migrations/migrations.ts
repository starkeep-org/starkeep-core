/**
 * The cloud database's migrations, in order (STA-295). A released migration
 * never changes. A change to the cloud's layout adds the next numbered file,
 * `NNNN_<name>.ts`, here and its entry in `catalog.ts`.
 */
import type { Migration } from "@starkeep/storage-adapter";
import baseline from "./0001_baseline";
import commonData from "./0002_common_data";
import appData from "./0003_app_data";
import ownAddressMovedAt from "./0004_own_address_moved_at";
import accountApps from "./0005_account_apps";
import fieldHlcs from "./0006_field_hlcs";
import libraryViews from "./0007_library_views";
import recordLiveSince from "./0008_record_live_since";
import accountNames from "./0009_account_names";
import appSharedData from "./0010_app_shared_data";
import publicSharePreviews from "./0011_public_share_previews";
import publicLinkPage from "./0012_public_link_page";
import appGroups from "./0013_app_groups";
import appGroupFiles from "./0014_app_group_files";

export const CLOUD_MIGRATIONS: readonly Migration[] = [
  baseline,
  commonData,
  appData,
  ownAddressMovedAt,
  accountApps,
  fieldHlcs,
  libraryViews,
  recordLiveSince,
  accountNames,
  appSharedData,
  publicSharePreviews,
  publicLinkPage,
  appGroups,
  appGroupFiles,
];

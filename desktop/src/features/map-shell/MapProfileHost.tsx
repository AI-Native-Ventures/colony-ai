import * as React from "react";

import { useAppNavigation } from "@/app/navigation/useAppNavigation";
import { useOpenDmMutation } from "@/features/channels/hooks";
import {
  type ProfilePanelTab,
  type ProfilePanelView,
  UserProfilePanel,
} from "@/features/profile/ui/UserProfilePanel";
import {
  profilePanelTabFromSearch,
  profilePanelViewFromSearch,
} from "@/features/profile/ui/UserProfilePanelUtils";
import { useIdentityQuery } from "@/shared/api/hooks";
import { useHistorySearchState } from "@/shared/hooks/useHistorySearchState";
import { useThreadPanelWidth } from "@/shared/hooks/useThreadPanelWidth";

const PROFILE_SEARCH_KEYS = ["profile", "profileTab", "profileView"] as const;

/**
 * Where a person's profile panel opens in the map shell: the map home with
 * `?profile=<pubkey>`. The map has no room for a panel, so while one is open
 * the map steps aside for it; closing the panel brings the map back.
 */
export function MapProfileHost() {
  const identityQuery = useIdentityQuery();
  const openDm = useOpenDmMutation();
  const { goChannel } = useAppNavigation();
  const width = useThreadPanelWidth();
  const { applyPatch, values } = useHistorySearchState(PROFILE_SEARCH_KEYS);
  const pubkey = values.profile;

  const handleOpenProfile = React.useCallback(
    (next: string) =>
      applyPatch({ profile: next, profileTab: null, profileView: null }),
    [applyPatch],
  );
  const handleClose = React.useCallback(
    () => applyPatch({ profile: null, profileTab: null, profileView: null }),
    [applyPatch],
  );
  const handleTab = React.useCallback(
    (tab: ProfilePanelTab, options?: { replace?: boolean }) =>
      applyPatch({ profileTab: tab === "info" ? null : tab }, options),
    [applyPatch],
  );
  const handleView = React.useCallback(
    (view: ProfilePanelView, options?: { replace?: boolean }) =>
      applyPatch({ profileView: view === "summary" ? null : view }, options),
    [applyPatch],
  );
  const handleOpenDm = React.useCallback(
    async (pubkeys: string[]) => {
      const dm = await openDm.mutateAsync({ pubkeys });
      await goChannel(dm.id);
    },
    [goChannel, openDm],
  );

  if (!pubkey) return null;
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-row justify-end overflow-hidden"
      data-testid="map-profile-host"
    >
      <UserProfilePanel
        canResetWidth={width.canReset}
        currentPubkey={identityQuery.data?.pubkey}
        onClose={handleClose}
        onOpenDm={handleOpenDm}
        onOpenProfile={handleOpenProfile}
        onResetWidth={width.onResetWidth}
        onResizeStart={width.onResizeStart}
        onTabChange={handleTab}
        onViewChange={handleView}
        pubkey={pubkey}
        tab={profilePanelTabFromSearch(values.profileTab)}
        view={profilePanelViewFromSearch(values.profileView)}
        widthPx={width.widthPx}
      />
    </div>
  );
}

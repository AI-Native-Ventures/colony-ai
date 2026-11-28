import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../theme/theme.dart';
import 'agent_placement_copy.dart';

const _noticeTag = 'colony_notice';
const _waitTag = 'mac_wait';

enum MacNoticeKind {
  /// The agent needs the owner's Mac and will finish when it is back.
  needsMac,

  /// The task that waited for the Mac is finished. The harness edits the same
  /// message, so the tags of the edit decide which card shows.
  needsMacDone,

  /// The owner cancelled the waiting task (contract update U1).
  needsMacCancelled,
}

/// A "Needs your Mac" message: its card kind and the waiting task it tracks.
class MacNotice {
  const MacNotice({required this.kind, this.waitId});

  final MacNoticeKind kind;

  /// The `mac_wait` id, when the message carries one.
  final String? waitId;
}

/// Reads the `colony_notice` tag of a message, or null when it is not a Mac
/// notice. Other notices (free AI busy, out of credit) are not Mac notices.
MacNotice? macNoticeFromTags(List<List<String>> tags) {
  MacNoticeKind? kind;
  String? waitId;
  for (final tag in tags) {
    if (tag.length < 2) continue;
    if (tag[0] == _noticeTag) {
      kind = switch (tag[1]) {
        'needsMac' => MacNoticeKind.needsMac,
        'needsMacDone' => MacNoticeKind.needsMacDone,
        'needsMacCancelled' => MacNoticeKind.needsMacCancelled,
        _ => kind,
      };
    } else if (tag[0] == _waitTag && waitId == null) {
      waitId = tag[1];
    }
  }
  return kind == null ? null : MacNotice(kind: kind, waitId: waitId);
}

/// The "Needs your Mac" card, the same card as Done, and as Cancelled, drawn
/// from the text of the message. Cancel shows on a waiting card only when the
/// app can act on it. There is no "Notify me": a finished task is announced by
/// a new message from the agent (contract update U2).
class MacNoticeCard extends StatelessWidget {
  const MacNoticeCard({
    required this.kind,
    required this.body,
    this.onNotify,
    this.notifying = true,
    this.onCancel,
    this.cancelling = false,
    this.errorText,
    super.key,
  });

  final MacNoticeKind kind;

  /// What the harness wrote: what is needed, what was finished, or the
  /// cancelled line.
  final String body;

  /// "Notify me": shown on a waiting card when set.
  final VoidCallback? onNotify;

  /// Notify me is pressed. It is on until the owner turns it off.
  final bool notifying;

  /// "Cancel": shown on a waiting card when set.
  final VoidCallback? onCancel;

  /// A cancel is on its way: the button waits for the card to change.
  final bool cancelling;

  /// A plain line under the actions when the last cancel failed.
  final String? errorText;

  @override
  Widget build(BuildContext context) {
    final tokens = context.mobileTokens;
    final typography = context.mobileTypography;
    final (title, icon, background, foreground, cardKey) = switch (kind) {
      MacNoticeKind.needsMac => (
        needsYourMacTitle,
        LucideIcons.laptop,
        tokens.warning,
        context.appColors.warning,
        'mac-notice-needs',
      ),
      MacNoticeKind.needsMacDone => (
        macTaskDoneTitle,
        LucideIcons.check,
        tokens.success,
        context.appColors.identityPresence,
        'mac-notice-done',
      ),
      MacNoticeKind.needsMacCancelled => (
        macTaskCancelledTitle,
        LucideIcons.x,
        tokens.soft,
        tokens.muted,
        'mac-notice-cancelled',
      ),
    };
    final showActions = kind == MacNoticeKind.needsMac && onCancel != null;

    return Container(
      key: ValueKey(cardKey),
      margin: const EdgeInsets.only(top: Grid.half, right: Grid.half),
      padding: const EdgeInsets.all(Grid.twelve),
      decoration: BoxDecoration(
        color: tokens.paper,
        border: Border.all(color: tokens.line),
        borderRadius: BorderRadius.circular(Radii.companyCard),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          MergeSemantics(
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                ExcludeSemantics(
                  child: Container(
                    width: 36,
                    height: 36,
                    decoration: BoxDecoration(
                      color: background,
                      borderRadius: BorderRadius.circular(Radii.field),
                    ),
                    child: Icon(icon, size: 18, color: foreground),
                  ),
                ),
                const SizedBox(width: Grid.xxs),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        title,
                        style: typography.companyEntryTitle.copyWith(
                          color: tokens.ink,
                        ),
                      ),
                      if (body.trim().isNotEmpty) ...[
                        const SizedBox(height: Grid.quarter),
                        Text(
                          body.trim(),
                          key: const ValueKey('mac-notice-body'),
                          style: typography.body.copyWith(color: tokens.ink),
                        ),
                      ],
                    ],
                  ),
                ),
              ],
            ),
          ),
          if (showActions) ...[
            const SizedBox(height: Grid.xxs),
            Wrap(
              spacing: Grid.xxs,
              runSpacing: Grid.xxs,
              children: [
                if (onNotify != null)
                  Semantics(
                    toggled: notifying,
                    child: notifying
                        ? FilledButton.icon(
                            key: const ValueKey('mac-notice-notify'),
                            onPressed: onNotify,
                            icon: const Icon(LucideIcons.check, size: 16),
                            label: const Text(notifyMeAction),
                          )
                        : OutlinedButton(
                            key: const ValueKey('mac-notice-notify'),
                            onPressed: onNotify,
                            child: const Text(notifyMeAction),
                          ),
                  ),
                if (onCancel != null)
                  OutlinedButton(
                    key: const ValueKey('mac-notice-cancel'),
                    onPressed: cancelling ? null : onCancel,
                    child: Text(cancelling ? cancellingLabel : cancelAction),
                  ),
              ],
            ),
            if (errorText != null)
              Padding(
                padding: const EdgeInsets.only(top: Grid.half),
                child: Text(
                  errorText!,
                  key: const ValueKey('mac-notice-error'),
                  style: typography.body.copyWith(color: tokens.ink),
                ),
              ),
          ],
        ],
      ),
    );
  }
}

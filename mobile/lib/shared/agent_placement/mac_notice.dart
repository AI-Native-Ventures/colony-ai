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
        _ => kind,
      };
    } else if (tag[0] == _waitTag && waitId == null) {
      waitId = tag[1];
    }
  }
  return kind == null ? null : MacNotice(kind: kind, waitId: waitId);
}

/// The "Needs your Mac" card and the same card as Done, drawn from the text of
/// the message. The actions show only when the app can act on them.
class MacNoticeCard extends StatelessWidget {
  const MacNoticeCard({
    required this.kind,
    required this.body,
    this.onNotify,
    this.onCancel,
    super.key,
  });

  final MacNoticeKind kind;

  /// What the harness wrote: what is needed, or what was finished.
  final String body;

  /// "Notify me": shown on a waiting card when set.
  final VoidCallback? onNotify;

  /// "Cancel": shown on a waiting card when set.
  final VoidCallback? onCancel;

  bool get _done => kind == MacNoticeKind.needsMacDone;

  @override
  Widget build(BuildContext context) {
    final tokens = context.mobileTokens;
    final typography = context.mobileTypography;
    final title = _done ? macTaskDoneTitle : needsYourMacTitle;
    final showActions = !_done && (onNotify != null || onCancel != null);

    return Container(
      key: ValueKey(_done ? 'mac-notice-done' : 'mac-notice-needs'),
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
                      color: _done ? tokens.success : tokens.warning,
                      borderRadius: BorderRadius.circular(Radii.field),
                    ),
                    child: Icon(
                      _done ? LucideIcons.check : LucideIcons.laptop,
                      size: 18,
                      color: _done
                          ? context.appColors.identityPresence
                          : context.appColors.warning,
                    ),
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
            Row(
              children: [
                if (onNotify != null)
                  FilledButton.icon(
                    onPressed: onNotify,
                    icon: const Icon(LucideIcons.check, size: 16),
                    label: const Text(notifyMeAction),
                  ),
                if (onNotify != null && onCancel != null)
                  const SizedBox(width: Grid.xxs),
                if (onCancel != null)
                  OutlinedButton(
                    onPressed: onCancel,
                    child: const Text(cancelAction),
                  ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

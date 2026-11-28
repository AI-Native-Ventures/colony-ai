import 'package:flutter/material.dart';
import 'package:flutter_hooks/flutter_hooks.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';

import '../../shared/agent_placement/agent_placement_copy.dart';
import '../../shared/agent_placement/mac_notice.dart';
import '../../shared/agent_placement/mac_wait_prefs.dart';
import 'send_message_provider.dart';

/// The tags a Cancel tap adds to its owner message (contract update U1).
List<List<String>> cancelMacWaitTags(String waitId) => [
  ['colony_action', 'cancelMacWait'],
  ['mac_wait', waitId],
];

/// A "Needs your Mac" message in a conversation. Cancel is offered to the
/// agent's owner only, and only while the task still waits. It sends a normal
/// owner message as a thread reply to the notice; the harness cancels the wait
/// and edits the notice, which turns this card to Cancelled.
class MacNoticeMessageCard extends HookConsumerWidget {
  const MacNoticeMessageCard({
    required this.notice,
    required this.noticeEventId,
    required this.agentPubkey,
    required this.channelId,
    required this.body,
    required this.canCancel,
    this.ownerPubkey,
    super.key,
  });

  final MacNotice notice;
  final String noticeEventId;
  final String agentPubkey;
  final String channelId;
  final String body;

  /// The signed-in person owns the agent.
  final bool canCancel;

  /// The owner's pubkey, whose Notify me choice this card reads and writes.
  final String? ownerPubkey;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final cancelling = useState(false);
    final cancelFailed = useState(false);
    final notifyFailed = useState(false);
    final saving = useState(false);
    final chosen = useState<bool?>(null);
    final waitId = notice.waitId;
    final owner = ownerPubkey;
    final canAct =
        canCancel && waitId != null && notice.kind == MacNoticeKind.needsMac;
    final stored = canAct && owner != null
        ? ref
              .watch(macWaitNotifyProvider((waitId: waitId, owner: owner)))
              .asData
              ?.value
        : null;
    final notify = chosen.value ?? stored ?? true;

    Future<void> toggleNotify() async {
      if (saving.value || waitId == null) return;
      saving.value = true;
      notifyFailed.value = false;
      final next = !notify;
      try {
        await setMacWaitNotify(
          ref.read(macWaitPrefsGatewayProvider),
          waitId: waitId,
          agent: agentPubkey,
          notify: next,
        );
        if (context.mounted) chosen.value = next;
      } on Object {
        if (context.mounted) notifyFailed.value = true;
      } finally {
        if (context.mounted) saving.value = false;
      }
    }

    Future<void> cancel() async {
      if (cancelling.value || waitId == null) return;
      cancelling.value = true;
      cancelFailed.value = false;
      try {
        await ref
            .read(sendMessageProvider)
            .call(
              channelId: channelId,
              content: cancelMacWaitMessage,
              parentEventId: noticeEventId,
              mentionPubkeys: [agentPubkey],
              mediaTags: cancelMacWaitTags(waitId),
            );
      } on Object {
        if (context.mounted) {
          cancelling.value = false;
          cancelFailed.value = true;
        }
      }
    }

    return MacNoticeCard(
      kind: notice.kind,
      body: body,
      onNotify: canAct ? toggleNotify : null,
      notifying: notify,
      onCancel: canAct ? cancel : null,
      cancelling: cancelling.value,
      errorText: cancelFailed.value
          ? cancelFailedMessage
          : notifyFailed.value
          ? notifyFailedMessage
          : null,
    );
  }
}

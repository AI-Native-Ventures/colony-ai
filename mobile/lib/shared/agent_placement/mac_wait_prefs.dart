import 'dart:convert';

import 'package:hooks_riverpod/hooks_riverpod.dart';

import '../relay/relay.dart';
import 'agent_placement_records.dart';

/// Reads the owner's Notify me choice for one waiting Mac task and writes a
/// new one. The choice is an owner-signed addressable event (kind 30683, `d` =
/// the wait id), so every device reads the latest one. No event means notify.
abstract interface class MacWaitPrefsGateway {
  Future<List<NostrEvent>> fetch(NostrFilter filter);

  Future<NostrEvent> publish({
    required int kind,
    required String content,
    required List<List<String>> tags,
  });
}

class RelayMacWaitPrefsGateway implements MacWaitPrefsGateway {
  const RelayMacWaitPrefsGateway({required this.session, required this.nsec});

  final RelaySessionNotifier session;
  final String? nsec;

  @override
  Future<List<NostrEvent>> fetch(NostrFilter filter) =>
      session.fetchHistory(filter, timeout: const Duration(seconds: 8));

  @override
  Future<NostrEvent> publish({
    required int kind,
    required String content,
    required List<List<String>> tags,
  }) => SignedEventRelay(
    session: session,
    nsec: nsec,
  ).submit(kind: kind, content: content, tags: tags);
}

final macWaitPrefsGatewayProvider = Provider<MacWaitPrefsGateway>(
  (ref) => RelayMacWaitPrefsGateway(
    session: ref.read(relaySessionProvider.notifier),
    nsec: ref.watch(relayConfigProvider).nsec,
  ),
);

/// The owner and wait a Notify me choice belongs to.
typedef MacWaitKey = ({String waitId, String owner});

/// The owner's latest Notify me choice for a wait, `true` when none was made.
/// A read that fails throws: the card then shows the default, and the next
/// open reads again.
final macWaitNotifyProvider = FutureProvider.autoDispose
    .family<bool, MacWaitKey>((ref, key) async {
      final events = await ref
          .watch(macWaitPrefsGatewayProvider)
          .fetch(
            NostrFilter(
              kinds: const [EventKind.macWaitPrefs],
              authors: [key.owner.toLowerCase()],
              tags: {
                '#d': [key.waitId],
              },
              limit: 20,
            ),
          );
      return latestMacWaitNotify(events, waitId: key.waitId, owner: key.owner);
    });

/// Writes the choice with one signed event.
Future<void> setMacWaitNotify(
  MacWaitPrefsGateway gateway, {
  required String waitId,
  required String agent,
  required bool notify,
}) async {
  await gateway.publish(
    kind: EventKind.macWaitPrefs,
    content: jsonEncode({'v': 1, 'notify': notify}),
    tags: [
      ['d', waitId],
      ['p', agent.toLowerCase()],
      ['agent', agent.toLowerCase()],
    ],
  );
}

/// The newest valid choice by [owner] for [waitId]; `true` when none exists.
bool latestMacWaitNotify(
  Iterable<NostrEvent> events, {
  required String waitId,
  required String owner,
}) {
  NostrEvent? newest;
  bool? value;
  for (final event in events) {
    final parsed = _parse(event, waitId: waitId, owner: owner);
    if (parsed == null) continue;
    if (newest == null || event.createdAt >= newest.createdAt) {
      newest = event;
      value = parsed;
    }
  }
  return value ?? true;
}

bool? _parse(
  NostrEvent event, {
  required String waitId,
  required String owner,
}) {
  if (event.kind != EventKind.macWaitPrefs ||
      event.pubkey.toLowerCase() != owner.toLowerCase() ||
      !eventHasValidSignature(event)) {
    return null;
  }
  final dTags = [
    for (final tag in event.tags)
      if (tag.length >= 2 && tag[0] == 'd') tag[1],
  ];
  if (dTags.length != 1 || dTags.single != waitId) return null;
  final Object? decoded;
  try {
    decoded = jsonDecode(event.content);
  } on FormatException {
    return null;
  }
  if (decoded is! Map || decoded['v'] != 1) return null;
  final notify = decoded['notify'];
  return notify is bool ? notify : null;
}

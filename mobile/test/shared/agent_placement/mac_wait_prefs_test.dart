import 'dart:convert';

import 'package:buzz/shared/agent_placement/mac_wait_prefs.dart';
import 'package:buzz/shared/relay/nostr_models.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:nostr/nostr.dart' as nostr;

const _ownerSecret =
    '1111111111111111111111111111111111111111111111111111111111111111';
const _otherSecret =
    '2222222222222222222222222222222222222222222222222222222222222222';
const _agent =
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

NostrEvent _prefs({
  required bool notify,
  String wait = 'wait-1',
  String secret = _ownerSecret,
  int createdAt = 1000,
  int v = 1,
}) => NostrEvent.fromJson(
  nostr.Event.from(
    kind: EventKind.macWaitPrefs,
    content: jsonEncode({'v': v, 'notify': notify}),
    tags: [
      ['d', wait],
      ['p', _agent],
      ['agent', _agent],
    ],
    secretKey: secret,
    createdAt: createdAt,
    verify: false,
  ).toMap(),
);

class _Gateway implements MacWaitPrefsGateway {
  _Gateway(this.events);

  final List<NostrEvent> events;
  final published = <({int kind, String content, List<List<String>> tags})>[];
  NostrFilter? lastFilter;

  @override
  Future<List<NostrEvent>> fetch(NostrFilter filter) async {
    lastFilter = filter;
    return events;
  }

  @override
  Future<NostrEvent> publish({
    required int kind,
    required String content,
    required List<List<String>> tags,
  }) async {
    published.add((kind: kind, content: content, tags: tags));
    return _prefs(notify: true);
  }
}

void main() {
  final owner = _prefs(notify: true).pubkey;

  group('latestMacWaitNotify', () {
    test('is on when the owner made no choice', () {
      expect(latestMacWaitNotify([], waitId: 'wait-1', owner: owner), isTrue);
    });

    test('the latest choice wins', () {
      final events = [
        _prefs(notify: false, createdAt: 2000),
        _prefs(notify: true, createdAt: 1000),
      ];
      expect(
        latestMacWaitNotify(events, waitId: 'wait-1', owner: owner),
        isFalse,
      );
    });

    test('ignores another wait, a forged author and a broken payload', () {
      final events = [
        _prefs(notify: false, wait: 'wait-2', createdAt: 3000),
        _prefs(notify: false, secret: _otherSecret, createdAt: 4000),
        _prefs(notify: false, v: 2, createdAt: 5000),
      ];
      expect(
        latestMacWaitNotify(events, waitId: 'wait-1', owner: owner),
        isTrue,
      );
    });
  });

  test('writes one owner event with the contract tags', () async {
    final gateway = _Gateway([]);

    await setMacWaitNotify(
      gateway,
      waitId: 'wait-1',
      agent: _agent,
      notify: false,
    );

    final event = gateway.published.single;
    expect(event.kind, 30683);
    expect(jsonDecode(event.content), {'v': 1, 'notify': false});
    expect(event.tags, [
      ['d', 'wait-1'],
      ['p', _agent],
      ['agent', _agent],
    ]);
  });

  test('the provider reads the owner events for that wait', () async {
    final gateway = _Gateway([_prefs(notify: false)]);
    final container = ProviderContainer(
      overrides: [macWaitPrefsGatewayProvider.overrideWithValue(gateway)],
    );
    addTearDown(container.dispose);

    final notify = await container.read(
      macWaitNotifyProvider((waitId: 'wait-1', owner: owner)).future,
    );

    expect(notify, isFalse);
    expect(gateway.lastFilter!.kinds, [30683]);
    expect(gateway.lastFilter!.authors, [owner]);
    expect(gateway.lastFilter!.tags, {
      '#d': ['wait-1'],
    });
  });
}

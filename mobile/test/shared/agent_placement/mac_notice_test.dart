import 'package:buzz/features/channels/timeline_message.dart';
import 'package:buzz/shared/agent_placement/mac_notice.dart';
import 'package:buzz/shared/relay/nostr_models.dart';
import 'package:buzz/shared/theme/theme.dart';
import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';
import 'package:flutter_test/flutter_test.dart';

const _channel = '11111111-2222-4333-8444-555555555555';
const _agent =
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

NostrEvent _notice() => const NostrEvent(
  id: 'notice1',
  pubkey: _agent,
  createdAt: 1000,
  kind: EventKind.streamMessage,
  tags: [
    ['h', _channel],
    ['colony_notice', 'needsMac'],
    ['mac_wait', 'wait-1'],
  ],
  content:
      "Acme proposal v3.docx, as a PDF. I'll finish this when your Mac is back.",
  sig: '',
);

NostrEvent _doneEdit() => const NostrEvent(
  id: 'done1',
  pubkey: _agent,
  createdAt: 2000,
  kind: EventKind.streamMessageEdit,
  tags: [
    ['h', _channel],
    ['e', 'notice1'],
    ['colony_notice', 'needsMacDone'],
    ['mac_wait', 'wait-1'],
  ],
  content: 'Your Mac came back at 19:04. Scout sent the proposal.',
  sig: '',
);

Widget _host(Widget child) => MaterialApp(
  theme: AppTheme.light(mobileTokens: MobileDesignTokens.light),
  home: Scaffold(body: Center(child: child)),
);

void main() {
  group('macNoticeFromTags', () {
    test('reads needsMac and its waiting task', () {
      final notice = macNoticeFromTags(_notice().tags);

      expect(notice?.kind, MacNoticeKind.needsMac);
      expect(notice?.waitId, 'wait-1');
    });

    test('reads needsMacDone', () {
      expect(
        macNoticeFromTags(_doneEdit().tags)?.kind,
        MacNoticeKind.needsMacDone,
      );
    });

    test('ignores other notices and untagged messages', () {
      expect(
        macNoticeFromTags(const [
          ['colony_notice', 'freeAiBusy'],
        ]),
        isNull,
      );
      expect(
        macNoticeFromTags(const [
          ['colony_notice', 'outOfCredit'],
          ['mac_wait', 'x'],
        ]),
        isNull,
      );
      expect(
        macNoticeFromTags(const [
          ['h', _channel],
        ]),
        isNull,
      );
      expect(
        macNoticeFromTags(const [
          ['colony_notice'],
        ]),
        isNull,
      );
    });
  });

  test('the edit that carries needsMacDone turns the message to Done', () {
    final waiting = formatTimeline([_notice()]).single;
    final finished = formatTimeline([_notice(), _doneEdit()]).single;

    expect(macNoticeFromTags(waiting.tags)?.kind, MacNoticeKind.needsMac);
    expect(macNoticeFromTags(finished.tags)?.kind, MacNoticeKind.needsMacDone);
    expect(
      finished.content,
      'Your Mac came back at 19:04. Scout sent the proposal.',
    );
  });

  testWidgets('needs_mac_card_renders_and_turns_done', (tester) async {
    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final waiting = formatTimeline([_notice()]).single;
    final finished = formatTimeline([_notice(), _doneEdit()]).single;

    await tester.pumpWidget(
      _host(
        MacNoticeCard(
          kind: macNoticeFromTags(waiting.tags)!.kind,
          body: waiting.content,
        ),
      ),
    );

    expect(find.text('Needs your Mac'), findsOneWidget);
    expect(
      find.text(
        "Acme proposal v3.docx, as a PDF. I'll finish this when your Mac is back.",
      ),
      findsOneWidget,
    );
    expect(find.text('Done'), findsNothing);

    await tester.pumpWidget(
      _host(
        MacNoticeCard(
          kind: macNoticeFromTags(finished.tags)!.kind,
          body: finished.content,
        ),
      ),
    );

    expect(find.text('Done'), findsOneWidget);
    expect(
      find.text('Your Mac came back at 19:04. Scout sent the proposal.'),
      findsOneWidget,
    );
    expect(find.text('Needs your Mac'), findsNothing);
  });

  testWidgets('Cancel shows on a waiting card only when wired', (tester) async {
    var cancelled = 0;

    await tester.pumpWidget(
      _host(const MacNoticeCard(kind: MacNoticeKind.needsMac, body: 'Need.')),
    );
    expect(find.text('Cancel'), findsNothing);

    await tester.pumpWidget(
      _host(
        MacNoticeCard(
          kind: MacNoticeKind.needsMac,
          body: 'Need.',
          onCancel: () => cancelled++,
        ),
      ),
    );
    expect(find.text('Notify me'), findsNothing);
    await tester.tap(find.text('Cancel'));
    expect(cancelled, 1);

    for (final kind in [
      MacNoticeKind.needsMacDone,
      MacNoticeKind.needsMacCancelled,
    ]) {
      await tester.pumpWidget(
        _host(MacNoticeCard(kind: kind, body: 'Over.', onCancel: () {})),
      );
      expect(find.text('Cancel'), findsNothing, reason: '$kind');
    }
  });

  testWidgets('Notify me shows pressed, or plain once turned off', (
    tester,
  ) async {
    var taps = 0;
    for (final notifying in [true, false]) {
      await tester.pumpWidget(
        _host(
          MacNoticeCard(
            kind: MacNoticeKind.needsMac,
            body: 'Need.',
            onNotify: () => taps++,
            notifying: notifying,
            onCancel: () {},
          ),
        ),
      );
      expect(find.text('Notify me'), findsOneWidget);
      expect(
        find.descendant(
          of: find.byKey(const ValueKey('mac-notice-notify')),
          matching: find.byIcon(LucideIcons.check),
        ),
        notifying ? findsOneWidget : findsNothing,
      );
      await tester.tap(find.text('Notify me'));
    }
    expect(taps, 2);

    await tester.pumpWidget(
      _host(
        MacNoticeCard(
          kind: MacNoticeKind.needsMacDone,
          body: 'Over.',
          onNotify: () {},
        ),
      ),
    );
    expect(find.text('Notify me'), findsNothing);
  });

  testWidgets('a cancel on its way disables the button and shows failures', (
    tester,
  ) async {
    await tester.pumpWidget(
      _host(
        MacNoticeCard(
          kind: MacNoticeKind.needsMac,
          body: 'Need.',
          onCancel: () {},
          cancelling: true,
        ),
      ),
    );
    expect(find.text('Cancelling'), findsOneWidget);
    expect(
      tester
          .widget<OutlinedButton>(
            find.byKey(const ValueKey('mac-notice-cancel')),
          )
          .onPressed,
      isNull,
    );

    await tester.pumpWidget(
      _host(
        MacNoticeCard(
          kind: MacNoticeKind.needsMac,
          body: 'Need.',
          onCancel: () {},
          errorText: 'Could not cancel. Try again.',
        ),
      ),
    );
    expect(find.text('Could not cancel. Try again.'), findsOneWidget);
    expect(find.text('Cancel'), findsOneWidget);
  });

  testWidgets('needsMacCancelled draws a plain Cancelled card', (tester) async {
    expect(
      macNoticeFromTags(const [
        ['colony_notice', 'needsMacCancelled'],
        ['mac_wait', 'wait-1'],
      ])?.kind,
      MacNoticeKind.needsMacCancelled,
    );

    await tester.pumpWidget(
      _host(
        const MacNoticeCard(
          kind: MacNoticeKind.needsMacCancelled,
          body: 'Cancelled at your request.',
        ),
      ),
    );

    expect(find.byKey(const ValueKey('mac-notice-cancelled')), findsOneWidget);
    expect(find.text('Cancelled'), findsOneWidget);
    expect(find.text('Needs your Mac'), findsNothing);
  });
}

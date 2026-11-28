import 'package:buzz/shared/agent_placement/agent_placement_provider.dart';
import 'package:buzz/shared/agent_placement/agent_placement_records.dart';
import 'package:buzz/shared/agent_placement/where_agent_works_card.dart';
import 'package:buzz/shared/theme/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';

const _agent =
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const _owner =
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const _mac = MacHands(deviceId: 'dev-1', deviceName: "Lerato's MacBook Pro");

AgentPlacement _placement({
  AgentHome home = AgentHome.cloud,
  AgentPlacementStatus? status = AgentPlacementStatus.asleep,
  MacHands? macHands,
  bool macOnline = false,
}) => AgentPlacement(
  agent: _agent,
  owner: _owner,
  home: home,
  generation: 4,
  status: status,
  cloudModel: 'deepseek/deepseek-v4.1-flash',
  macHands: macHands,
  macOnline: macOnline,
);

Widget _host(AgentPlacement? placement) => ProviderScope(
  overrides: [
    agentPlacementProvider(
      _agent,
    ).overrideWith((ref) => Stream.value(placement)),
  ],
  child: MaterialApp(
    theme: AppTheme.light(mobileTokens: MobileDesignTokens.light),
    home: const Scaffold(
      body: SingleChildScrollView(
        child: WhereAgentWorksCard(agentPubkey: _agent, agentName: 'Scout'),
      ),
    ),
  ),
);

void main() {
  testWidgets('profile_shows_mac_is_off', (tester) async {
    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    await tester.pumpWidget(_host(_placement(macHands: _mac)));
    await tester.pumpAndSettle();

    expect(find.text('WHERE SCOUT WORKS'), findsOneWidget);
    expect(find.text('This Mac'), findsOneWidget);
    expect(find.text('Cloud'), findsOneWidget);
    expect(find.text('Colony credits · DeepSeek V4.1 Flash'), findsOneWidget);
    expect(find.text('Asleep'), findsOneWidget);
    expect(find.text('Wakes when you message'), findsOneWidget);
    expect(find.text("Use this Mac when it's on"), findsOneWidget);
    expect(
      find.text(
        "Scout can open your files and programs on Lerato's MacBook Pro "
        'while Colony is open on it. Only your messages can make it.',
      ),
      findsOneWidget,
    );
    expect(find.text('Mac is off'), findsOneWidget);
    expect(find.text('Mac connected'), findsNothing);
    expect(
      find.text('Scout works on its cloud computer until your Mac is back'),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('where-agent-works-toggle-on')),
      findsOneWidget,
    );
  });

  testWidgets('shows Mac connected without the cloud-until-back note', (
    tester,
  ) async {
    await tester.pumpWidget(_host(_placement(macHands: _mac, macOnline: true)));
    await tester.pumpAndSettle();

    expect(find.text('Mac connected'), findsOneWidget);
    expect(find.text('Mac is off'), findsNothing);
    expect(
      find.byKey(const ValueKey('where-agent-works-mac-off-note')),
      findsNothing,
    );
  });

  testWidgets('shows lending off when the head names no Mac', (tester) async {
    await tester.pumpWidget(_host(_placement()));
    await tester.pumpAndSettle();

    expect(find.text("Use this Mac when it's on"), findsOneWidget);
    expect(
      find.byKey(const ValueKey('where-agent-works-toggle-off')),
      findsOneWidget,
    );
    expect(find.text('Mac is off'), findsNothing);
    expect(find.text('Mac connected'), findsNothing);
  });

  testWidgets('an agent on a Mac shows no cloud settings', (tester) async {
    await tester.pumpWidget(
      _host(_placement(home: AgentHome.mac, status: null)),
    );
    await tester.pumpAndSettle();

    expect(find.text('WHERE SCOUT WORKS'), findsOneWidget);
    expect(find.text("Use this Mac when it's on"), findsNothing);
    expect(find.text('Asleep'), findsNothing);
  });

  testWidgets('an agent with no placement head shows nothing', (tester) async {
    await tester.pumpWidget(_host(null));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('where-agent-works-card')), findsNothing);
    expect(find.text('WHERE SCOUT WORKS'), findsNothing);
  });

  testWidgets('the phone card is read only', (tester) async {
    await tester.pumpWidget(_host(_placement(macHands: _mac)));
    await tester.pumpAndSettle();

    expect(find.byType(Switch), findsNothing);
    expect(find.byType(InkWell), findsNothing);
    expect(find.byType(GestureDetector), findsNothing);
  });

  testWidgets('exposes the Mac toggle to screen readers once', (tester) async {
    final handle = tester.ensureSemantics();
    await tester.pumpWidget(_host(_placement(macHands: _mac)));
    await tester.pumpAndSettle();

    expect(find.bySemanticsLabel("Use this Mac when it's on"), findsOneWidget);
    handle.dispose();
  });
}

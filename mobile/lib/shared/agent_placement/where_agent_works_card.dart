import 'package:flutter/material.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';

import '../theme/theme.dart';
import 'agent_placement_copy.dart';
import 'agent_placement_provider.dart';
import 'agent_placement_records.dart';

/// "Where Scout works" on an agent's profile: a read-only view of the
/// placement. It shows nothing for an agent with no placement head (that agent
/// works on a Mac and has no cloud settings to show), and the phone never
/// changes the placement: that stays on the Mac.
class WhereAgentWorksCard extends ConsumerWidget {
  const WhereAgentWorksCard({
    required this.agentPubkey,
    required this.agentName,
    super.key,
  });

  final String agentPubkey;
  final String agentName;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final placement = ref
        .watch(agentPlacementProvider(agentPubkey.toLowerCase()))
        .asData
        ?.value;
    if (placement == null) return const SizedBox.shrink();
    return WhereAgentWorksView(placement: placement, agentName: agentName);
  }
}

/// The card itself, drawn from a placement. Split out so it can be drawn with
/// any placement.
class WhereAgentWorksView extends StatelessWidget {
  const WhereAgentWorksView({
    required this.placement,
    required this.agentName,
    super.key,
  });

  final AgentPlacement placement;
  final String agentName;

  @override
  Widget build(BuildContext context) {
    final tokens = context.mobileTokens;
    final typography = context.mobileTypography;
    final inCloud = placement.inCloud;
    final badge = inCloud ? agentStatusLabel(placement.status) : null;
    final line = inCloud ? agentStatusLine(placement.status) : null;
    final setup = inCloud ? cloudSetupLabel(placement.cloudModel) : null;

    return Container(
      key: const ValueKey('where-agent-works-card'),
      margin: const EdgeInsets.only(top: Grid.xxs),
      padding: const EdgeInsets.all(Grid.gutter),
      decoration: BoxDecoration(
        color: tokens.paper,
        border: Border.all(color: tokens.line),
        borderRadius: BorderRadius.circular(Radii.companyCard),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Semantics(
            header: true,
            child: Text(
              whereAgentWorksTitle(agentName).toUpperCase(),
              style: typography.companySection.copyWith(color: tokens.muted),
            ),
          ),
          const SizedBox(height: Grid.twelve),
          _HomeSegments(inCloud: inCloud),
          if (setup != null) ...[
            const SizedBox(height: Grid.twelve),
            Text(setup, style: typography.body.copyWith(color: tokens.muted)),
          ],
          if (badge != null || line != null) ...[
            const SizedBox(height: Grid.xxs),
            Wrap(
              crossAxisAlignment: WrapCrossAlignment.center,
              spacing: Grid.xxs,
              runSpacing: Grid.half,
              children: [
                if (badge != null)
                  _Pill(
                    key: const ValueKey('where-agent-works-status'),
                    label: badge,
                    background: tokens.soft,
                    foreground: tokens.ink,
                  ),
                if (line != null)
                  Text(
                    line,
                    style: typography.body.copyWith(color: tokens.muted),
                  ),
              ],
            ),
          ],
          if (inCloud) ...[
            const SizedBox(height: Grid.twelve),
            Divider(height: 1, color: tokens.line),
            const SizedBox(height: Grid.twelve),
            _MacRow(placement: placement, agentName: agentName),
          ],
        ],
      ),
    );
  }
}

class _HomeSegments extends StatelessWidget {
  const _HomeSegments({required this.inCloud});

  final bool inCloud;

  @override
  Widget build(BuildContext context) {
    final tokens = context.mobileTokens;
    return Semantics(
      label: 'Works in',
      value: inCloud ? agentHomeCloudLabel : agentHomeMacLabel,
      child: ExcludeSemantics(
        child: Container(
          key: const ValueKey('where-agent-works-segments'),
          padding: const EdgeInsets.all(Grid.half),
          decoration: BoxDecoration(
            color: tokens.soft,
            borderRadius: BorderRadius.circular(Radii.field),
          ),
          child: Row(
            children: [
              Expanded(
                child: _Segment(label: agentHomeMacLabel, selected: !inCloud),
              ),
              Expanded(
                child: _Segment(label: agentHomeCloudLabel, selected: inCloud),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _Segment extends StatelessWidget {
  const _Segment({required this.label, required this.selected});

  final String label;
  final bool selected;

  @override
  Widget build(BuildContext context) {
    final tokens = context.mobileTokens;
    return Container(
      alignment: Alignment.center,
      padding: const EdgeInsets.symmetric(vertical: Grid.xxs),
      decoration: BoxDecoration(
        color: selected ? tokens.paper : Colors.transparent,
        borderRadius: BorderRadius.circular(Radii.md),
        border: selected ? Border.all(color: tokens.line) : null,
      ),
      child: Text(
        label,
        style: context.mobileTypography.identityName.copyWith(
          color: selected ? tokens.ink : tokens.muted,
          fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
        ),
      ),
    );
  }
}

class _MacRow extends StatelessWidget {
  const _MacRow({required this.placement, required this.agentName});

  final AgentPlacement placement;
  final String agentName;

  @override
  Widget build(BuildContext context) {
    final tokens = context.mobileTokens;
    final typography = context.mobileTypography;
    final lending = placement.macHands;
    final online = placement.macOnline;

    return Column(
      key: const ValueKey('where-agent-works-mac'),
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Semantics(
          label: useThisMacTitle,
          value: lending == null ? 'Off' : 'On',
          child: ExcludeSemantics(
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    useThisMacTitle,
                    style: typography.companyEntryTitle.copyWith(
                      color: tokens.ink,
                    ),
                  ),
                ),
                _ReadOnlyToggle(on: lending != null),
              ],
            ),
          ),
        ),
        if (lending != null) ...[
          const SizedBox(height: Grid.xxs),
          Text(
            useThisMacDescription(agentName, lending.deviceName),
            style: typography.body.copyWith(color: tokens.ink),
          ),
          const SizedBox(height: Grid.xxs),
          _Pill(
            key: const ValueKey('where-agent-works-mac-state'),
            label: online ? macConnectedLabel : macIsOffLabel,
            background: online ? tokens.success : tokens.warning,
            foreground: online
                ? context.appColors.identityPresence
                : context.appColors.warning,
            dot: true,
          ),
          if (!online) ...[
            const SizedBox(height: Grid.xxs),
            Text(
              cloudUntilMacBack(agentName),
              key: const ValueKey('where-agent-works-mac-off-note'),
              style: typography.body.copyWith(color: tokens.muted),
            ),
          ],
        ],
      ],
    );
  }
}

/// A switch that only shows state: the phone does not change lending.
class _ReadOnlyToggle extends StatelessWidget {
  const _ReadOnlyToggle({required this.on});

  final bool on;

  @override
  Widget build(BuildContext context) {
    final tokens = context.mobileTokens;
    return Container(
      key: ValueKey('where-agent-works-toggle-${on ? 'on' : 'off'}'),
      width: 52,
      height: 32,
      padding: const EdgeInsets.all(Grid.half),
      alignment: on ? Alignment.centerRight : Alignment.centerLeft,
      decoration: BoxDecoration(
        color: on ? tokens.action : tokens.soft,
        borderRadius: BorderRadius.circular(Radii.full),
      ),
      child: Container(
        width: 24,
        height: 24,
        decoration: BoxDecoration(
          color: on ? tokens.onAction : tokens.muted,
          shape: BoxShape.circle,
        ),
      ),
    );
  }
}

class _Pill extends StatelessWidget {
  const _Pill({
    required this.label,
    required this.background,
    required this.foreground,
    this.dot = false,
    super.key,
  });

  final String label;
  final Color background;
  final Color foreground;
  final bool dot;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: Grid.twelve,
        vertical: Grid.half,
      ),
      decoration: BoxDecoration(
        color: background,
        borderRadius: BorderRadius.circular(Radii.full),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (dot) ...[
            Container(
              width: 8,
              height: 8,
              decoration: BoxDecoration(
                color: foreground,
                shape: BoxShape.circle,
              ),
            ),
            const SizedBox(width: Grid.half),
          ],
          Text(
            label,
            style: context.mobileTypography.identityName.copyWith(
              color: foreground,
            ),
          ),
        ],
      ),
    );
  }
}

import 'package:flutter/material.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../theme/theme.dart';
import 'agent_placement_copy.dart';
import 'agent_placement_provider.dart';

const _stepTag = 'colony_step';
const _moreTag = 'colony_steps_more';
const _maxSteps = 3;

/// Where a tool step ran.
enum StepPlace { mac, cloud }

class StepChip {
  const StepChip({required this.label, required this.place});

  final String label;
  final StepPlace place;
}

/// The steps a reply carries: up to three chips, and how many more ran.
class StepChips {
  const StepChips({required this.steps, this.more = 0});

  final List<StepChip> steps;
  final int more;

  bool get hasMac => steps.any((step) => step.place == StepPlace.mac);
}

/// Reads `["colony_step", label, "mac"|"cloud"]` tags in the order they came,
/// at most three, plus `["colony_steps_more", n]`. A tag that breaks the shape
/// is skipped. Null when the message carries no step.
StepChips? stepChipsFromTags(List<List<String>> tags) {
  final steps = <StepChip>[];
  var more = 0;
  for (final tag in tags) {
    if (tag.length >= 3 && tag[0] == _stepTag) {
      final label = tag[1].trim();
      final place = switch (tag[2]) {
        'mac' => StepPlace.mac,
        'cloud' => StepPlace.cloud,
        _ => null,
      };
      if (label.isEmpty || place == null || steps.length >= _maxSteps) {
        continue;
      }
      steps.add(StepChip(label: label, place: place));
    } else if (tag.length >= 2 && tag[0] == _moreTag) {
      final parsed = int.tryParse(tag[1]);
      if (parsed != null && parsed > 0) more = parsed;
    }
  }
  return steps.isEmpty ? null : StepChips(steps: steps, more: more);
}

/// The chips above a reply (board 10.4): the label, then where it ran.
class StepChipRow extends ConsumerWidget {
  const StepChipRow({
    required this.chips,
    required this.agentPubkey,
    super.key,
  });

  final StepChips chips;
  final String agentPubkey;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    // The Mac's name comes from the agent's placement head; read it only when
    // a chip needs it.
    final macName = chips.hasMac
        ? ref
              .watch(agentPlacementProvider(agentPubkey.toLowerCase()))
              .asData
              ?.value
              ?.macHands
              ?.deviceName
        : null;
    return StepChipWrap(chips: chips, macName: macName);
  }
}

/// The chips drawn from known text.
class StepChipWrap extends StatelessWidget {
  const StepChipWrap({required this.chips, this.macName, super.key});

  final StepChips chips;
  final String? macName;

  @override
  Widget build(BuildContext context) {
    final tokens = context.mobileTokens;
    return Padding(
      padding: const EdgeInsets.only(bottom: Grid.half),
      child: Wrap(
        key: const ValueKey('step-chips'),
        spacing: Grid.half,
        runSpacing: Grid.half,
        children: [
          for (final step in chips.steps) _Chip(step: step, macName: macName),
          if (chips.more > 0)
            Container(
              key: const ValueKey('step-chips-more'),
              padding: const EdgeInsets.symmetric(
                horizontal: Grid.xxs,
                vertical: Grid.half,
              ),
              child: Text(
                moreSteps(chips.more),
                style: context.mobileTypography.metadata.copyWith(
                  color: tokens.muted,
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _Chip extends StatelessWidget {
  const _Chip({required this.step, required this.macName});

  final StepChip step;
  final String? macName;

  @override
  Widget build(BuildContext context) {
    final tokens = context.mobileTokens;
    final typography = context.mobileTypography;
    final mac = step.place == StepPlace.mac;
    final where = mac ? onMacStep(macName) : inTheCloudStep;
    return Semantics(
      container: true,
      label: '${step.label} $where',
      child: ExcludeSemantics(
        child: Container(
          key: ValueKey('step-chip-${mac ? 'mac' : 'cloud'}'),
          constraints: const BoxConstraints(maxWidth: 320),
          padding: const EdgeInsets.symmetric(
            horizontal: Grid.xxs,
            vertical: Grid.half,
          ),
          decoration: BoxDecoration(
            color: tokens.soft,
            borderRadius: BorderRadius.circular(Radii.full),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Flexible(
                child: Text(
                  step.label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: typography.identityName.copyWith(color: tokens.ink),
                ),
              ),
              const SizedBox(width: Grid.half),
              Icon(
                mac ? LucideIcons.laptop : LucideIcons.cloud,
                size: 12,
                color: tokens.action,
              ),
              const SizedBox(width: Grid.quarter),
              Text(
                where,
                maxLines: 1,
                style: typography.identityName.copyWith(color: tokens.action),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

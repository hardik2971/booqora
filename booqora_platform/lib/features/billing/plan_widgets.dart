import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:provider/provider.dart';

import '../../core/format.dart';
import '../../core/theme.dart';
import '../../data/billing.dart';
import '../../data/db.dart';
import '../../data/session.dart';

/// Explains why a change was refused by the plan, with a way to the plans page for the owner.
Future<void> showPlanLimitDialog(BuildContext context, PlanLimitException e) {
  final owner = Session.instance.isOwner;
  return showDialog<void>(
    context: context,
    builder: (c) => AlertDialog(
      icon: const Icon(Icons.workspace_premium_outlined, color: AppColors.primary, size: 32),
      title: Text(Session.instance.readOnly ? 'Your plan has ended' : 'Plan limit reached'),
      content: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 420), child: Text(e.message)),
      actions: [
        TextButton(onPressed: () => Navigator.pop(c), child: Text(owner && e.upgrade ? 'Not now' : 'OK')),
        if (owner && e.upgrade)
          FilledButton(
            onPressed: () {
              Navigator.pop(c);
              context.go('/settings/billing');
            },
            child: const Text('View plans'),
          ),
      ],
    ),
  );
}

/// Shows [e] as the plan dialog when it is a plan refusal; returns false for any other error.
Future<bool> handlePlanError(BuildContext context, Object e) async {
  if (e is! PlanLimitException) return false;
  if (context.mounted) await showPlanLimitDialog(context, e);
  return true;
}

/// Thin line at the top of the app with the plan's next date or problem, and what to do:
/// read-only, failed payment, trial days left, a cancelled plan ending, or a renewal coming up.
class PlanBanner extends StatelessWidget {
  const PlanBanner({super.key});

  /// How many days before a renewal the owner is reminded.
  static const renewalNoticeDays = 3;

  @override
  Widget build(BuildContext context) {
    final s = context.watch<Session>();
    final b = s.billing;
    if (b == null) return const SizedBox.shrink();
    final v = _notice(b, s.isOwner);
    if (v == null) return const SizedBox.shrink();
    final loc = GoRouterState.of(context).uri.path;
    return Material(
      color: v.bg,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
        child: Row(
          children: [
            Icon(v.icon, color: v.fg, size: 18),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                v.text,
                style: const TextStyle(color: AppColors.ink, fontSize: 13, fontWeight: FontWeight.w500),
              ),
            ),
            if (s.isOwner && loc != '/settings/billing')
              TextButton(
                onPressed: () => context.go('/settings/billing'),
                style: TextButton.styleFrom(foregroundColor: v.fg, visualDensity: VisualDensity.compact),
                child: Text(v.action),
              ),
          ],
        ),
      ),
    );
  }

  static String _days(int n) => '$n day${n == 1 ? '' : 's'}';

  static _Notice? _notice(BillingState b, bool owner) {
    if (!b.active) {
      return _Notice(
        owner
            ? 'Your plan has ended, so this workspace is read-only. Choose a plan to make changes again.'
            : 'This workspace is read-only because its plan has ended. Ask the owner to choose a plan.',
        AppColors.danger,
        AppColors.dangerSoft,
        Icons.lock_outline,
        'Choose a plan',
      );
    }
    if (b.status == 'past_due') {
      return _Notice(
        owner
            ? 'Your last plan payment failed. Update your payment details to keep access.'
            : 'The last plan payment failed. The workspace owner has been asked to update it.',
        AppColors.warning,
        AppColors.warningSoft,
        Icons.credit_card_off_outlined,
        'Manage plan',
      );
    }
    if (b.trialing) {
      final n = b.trialDaysLeft;
      final until = b.trialEndsAt != null ? ' (until ${Fmt.date(b.trialEndsAt!)})' : '';
      final soon = n <= 3;
      final what = owner ? 'Choose a plan to keep full access.' : 'Ask the workspace owner to choose a plan to keep full access.';
      return _Notice(
        soon
            ? 'Your free trial of the ${b.planName} plan ends in ${_days(n)}$until. $what'
            : 'Free trial of the ${b.planName} plan: ${_days(n)} left$until.',
        soon ? AppColors.warning : AppColors.primary,
        soon ? AppColors.warningSoft : AppColors.primarySoft,
        Icons.hourglass_bottom_outlined,
        'Choose a plan',
      );
    }
    final end = b.currentPeriodEnd;
    if (b.cancelAtPeriodEnd && end != null) {
      return _Notice(
        'Your ${b.planName} plan ends on ${Fmt.date(end)} (${_days(b.periodDaysLeft)} left) and will not renew. '
            '${owner ? 'Open Plan & billing to keep it or choose another plan.' : 'Ask the workspace owner if you need it after that.'}',
        AppColors.warning,
        AppColors.warningSoft,
        Icons.event_busy_outlined,
        'Keep my plan',
      );
    }
    if (owner && b.hasSubscription && end != null && b.periodDaysLeft <= renewalNoticeDays) {
      final price = b.amount > 0 && b.currency != null ? ' for ${planPrice(b.amount, b.currency!, b.interval ?? 'month')}' : '';
      return _Notice(
        'Your ${b.planName} plan renews on ${Fmt.date(end)} (in ${_days(b.periodDaysLeft)})$price. Nothing to do if that is fine.',
        AppColors.primary,
        AppColors.primarySoft,
        Icons.autorenew,
        'Manage plan',
      );
    }
    return null;
  }
}

class _Notice {
  final String text;
  final Color fg, bg;
  final IconData icon;
  final String action;
  const _Notice(this.text, this.fg, this.bg, this.icon, this.action);
}

/// Shown on a module the plan does not include (online store, online payments): what is
/// switched off, and for the owner a way to the plans.
class PlanFeatureNotice extends StatelessWidget {
  final String feature; // 'onlineStore' | 'onlinePayments'
  final EdgeInsets padding; // only applied while the notice is shown
  const PlanFeatureNotice(this.feature, {super.key, this.padding = EdgeInsets.zero});

  @override
  Widget build(BuildContext context) {
    final s = context.watch<Session>();
    if (s.feature(feature)) return const SizedBox.shrink();
    final plan = s.billing?.planName.isNotEmpty == true ? s.billing!.planName : 'current';
    final store = feature == 'onlineStore';
    final title = store ? 'Online store bookings are not in your $plan plan' : 'Online payments are not in your $plan plan';
    final body = store
        ? 'Your booking page stays online, but customers cannot place orders on it until the plan includes online store bookings.'
        : 'Customers cannot pay online at checkout until the plan includes online payments. Manual payment methods still work.';
    return Padding(
      padding: padding,
      child: Container(
        padding: const EdgeInsets.all(18),
        decoration: BoxDecoration(
          color: AppColors.primarySoft,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: AppColors.primary.withValues(alpha: 0.25)),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Icon(Icons.lock_outline, color: AppColors.primary),
            const SizedBox(width: 14),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    title,
                    style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 15, color: AppColors.ink),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    s.isOwner ? body : '$body Ask the workspace owner to change the plan.',
                    style: const TextStyle(color: AppColors.inkSoft, height: 1.4),
                  ),
                  if (s.isOwner) ...[
                    const SizedBox(height: 12),
                    FilledButton.icon(
                      onPressed: () => context.go('/settings/billing'),
                      icon: const Icon(Icons.workspace_premium_outlined, size: 18),
                      label: const Text('View plans'),
                    ),
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// "3 of 5 used" with a bar. [limit] -1 = unlimited.
class UsageMeter extends StatelessWidget {
  final String label;
  final IconData icon;
  final int used;
  final int limit;
  const UsageMeter({super.key, required this.label, required this.icon, required this.used, required this.limit});

  @override
  Widget build(BuildContext context) {
    final unlimited = limit < 0;
    final ratio = unlimited || limit == 0 ? 0.0 : (used / limit).clamp(0.0, 1.0);
    final full = !unlimited && used >= limit;
    final color = full ? AppColors.danger : (ratio >= 0.8 ? AppColors.warning : AppColors.primary);
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(color: AppColors.bg, borderRadius: BorderRadius.circular(12)),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Icon(icon, color: AppColors.primary, size: 20),
              const SizedBox(width: 10),
              Expanded(
                child: Text(label, style: const TextStyle(color: AppColors.inkSoft)),
              ),
              Text(
                unlimited ? '${Fmt.integer(used)} · Unlimited' : '${Fmt.integer(used)} of ${Fmt.integer(limit)}',
                style: TextStyle(fontWeight: FontWeight.w800, color: full ? AppColors.danger : AppColors.ink),
              ),
            ],
          ),
          const SizedBox(height: 10),
          ClipRRect(
            borderRadius: BorderRadius.circular(4),
            child: LinearProgressIndicator(
              value: unlimited ? 0 : ratio,
              minHeight: 6,
              backgroundColor: AppColors.border,
              valueColor: AlwaysStoppedAnimation(color),
            ),
          ),
        ],
      ),
    );
  }
}

/// Price text such as "₹999 / month".
String planPrice(num amount, String currency, String interval) {
  final sym =
      const {'INR': '₹', 'USD': '\$', 'EUR': '€', 'GBP': '£', 'AUD': 'A\$', 'CAD': 'C\$', 'SGD': 'S\$', 'AED': 'AED '}[currency] ?? '$currency ';
  final v = amount == amount.roundToDouble() ? amount.toInt().toString() : amount.toStringAsFixed(2);
  return '$sym${_group(v)} / ${interval == 'year' ? 'year' : 'month'}';
}

String _group(String v) {
  final parts = v.split('.');
  final s = parts[0].replaceAllMapped(RegExp(r'\B(?=(\d{3})+(?!\d))'), (m) => ',');
  return parts.length > 1 ? '$s.${parts[1]}' : s;
}

/// "Unlimited" or "5 team members".
String limitText(int n, String noun) => n < 0 ? 'Unlimited ${noun}s' : '${Fmt.integer(n)} $noun${n == 1 ? '' : 's'}';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/format.dart';
import '../../core/theme.dart';
import '../../data/billing.dart';
import '../../data/session.dart';
import '../../widgets/anim.dart';
import '../../widgets/common.dart';
import '../../widgets/inputs.dart';
import '../../widgets/page.dart';
import '../billing/plan_widgets.dart';
import '../settings/settings_kit.dart';

/// Platform admin: the platform owner's own area (subscription plans, the gateway that receives
/// the plan fees, every workspace's plan, and the income). Visible only with the platformAdmin
/// claim; every action is checked again by the `platformBilling` Cloud Function.
class PlatformAdminPage extends StatefulWidget {
  final String tab;
  const PlatformAdminPage({super.key, this.tab = 'income'});

  @override
  State<PlatformAdminPage> createState() => _PlatformAdminPageState();
}

const _tabs = ['income', 'plans', 'workspaces', 'settings'];
const _tabLabels = ['Income', 'Plans', 'Workspaces', 'Billing settings'];

class _PlatformAdminPageState extends State<PlatformAdminPage> {
  Future<Map<String, dynamic>>? _data;

  void reload() => setState(() => _data = PlatformBilling.call('get'));

  @override
  Widget build(BuildContext context) => ListenableBuilder(listenable: Session.instance, builder: (context, _) => _build(context));

  Widget _build(BuildContext context) {
    final s = Session.instance;
    if (!s.claimsChecked) return const Center(child: CircularProgressIndicator());
    if (!s.platformAdmin) {
      return const PageBody(children: [
        EmptyState(
          icon: Icons.admin_panel_settings_outlined,
          title: 'Platform owners only',
          message: 'This area is for the owner of the Booqora platform. The setup guide explains how to grant it from the command line.',
        ),
      ]);
    }
    _data ??= PlatformBilling.call('get');
    final tab = _tabs.contains(widget.tab) ? widget.tab : 'income';
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      PageHeader(
        title: 'Platform admin',
        subtitle: 'Subscription plans, the payment gateway for plan fees, and every workspace on the platform',
        actions: [IconButton(tooltip: 'Refresh', onPressed: reload, icon: const Icon(Icons.refresh))],
      ),
      Padding(
        padding: const EdgeInsets.fromLTRB(28, 0, 28, 12),
        child: Align(
          alignment: Alignment.centerLeft,
          child: PillTabs(tabs: _tabLabels, index: _tabs.indexOf(tab), onChanged: (i) => context.go('/platform/${_tabs[i]}')),
        ),
      ),
      Expanded(
        child: FutureBuilder<Map<String, dynamic>>(
          future: _data,
          builder: (context, snap) {
            if (snap.hasError) return PageBody(children: [InfoBanner(friendlyError(snap.error!), tone: Tone.danger, actionLabel: 'Try again', onAction: reload)]);
            if (!snap.hasData) return const PageBody(children: [LoadingView(rows: 4)]);
            final d = snap.data!;
            return KeyedSubtree(
              key: ValueKey(tab),
              child: switch (tab) {
                'plans' => _PlansTab(data: d, reload: reload),
                'workspaces' => _WorkspacesTab(data: d),
                'settings' => _SettingsTab(data: d, reload: reload),
                _ => _IncomeTab(data: d),
              },
            );
          },
        ),
      ),
    ]);
  }
}

Map<String, dynamic> _map(dynamic v) => v is Map ? Map<String, dynamic>.from(v) : <String, dynamic>{};
List<Plan> _plans(Map<String, dynamic> d) => (d['plans'] as List? ?? []).map((p) => Plan.of(Map.from(p as Map))).toList();
String _money(num v, String cur) => planPrice(v, cur, 'month').replaceAll(' / month', '');

// ---------------------------------------------------------------- Income
class _IncomeTab extends StatefulWidget {
  final Map<String, dynamic> data;
  const _IncomeTab({required this.data});

  @override
  State<_IncomeTab> createState() => _IncomeTabState();
}

class _IncomeTabState extends State<_IncomeTab> {
  bool _test = false;
  late Future<Map<String, dynamic>> _rev = _load();

  Future<Map<String, dynamic>> _load() => PlatformBilling.call('revenue', {'includeTest': _test});

  @override
  Widget build(BuildContext context) {
    final cfg = _map(widget.data['config']);
    return FutureBuilder<Map<String, dynamic>>(
      future: _rev,
      builder: (context, snap) {
        final r = snap.data;
        final cur = (r?['currency'] ?? cfg['currency'] ?? 'INR').toString();
        final counts = _map(r?['counts']);
        final months = _map(r?['months']);
        final recent = (r?['recent'] as List? ?? []).map((e) => _map(e)).toList();
        return PageBody(children: [
          if (cfg['enabled'] != true)
            InfoBanner('Subscriptions are switched off. Workspaces use Booqora without a plan. Switch them on in Billing settings.',
                    tone: Tone.warning, actionLabel: 'Open settings', onAction: () => context.go('/platform/settings'))
                .enter(0),
          if (cfg['enabled'] != true) const SizedBox(height: 16),
          Row(children: [
            const Expanded(child: SectionTitle('Plan income', subtitle: 'Plan fees paid by workspaces to your gateway account')),
            const Text('Include test payments', style: TextStyle(color: AppColors.inkSoft)),
            Switch(value: _test, onChanged: (v) => setState(() {
                  _test = v;
                  _rev = _load();
                })),
          ]),
          if (snap.hasError)
            InfoBanner(friendlyError(snap.error!), tone: Tone.danger)
          else if (r == null)
            const LoadingView(rows: 2)
          else ...[
            MetricRow(children: [
              _metric('Total received', _money(r['total'] as num? ?? 0, cur), Icons.account_balance_wallet_outlined, 0),
              _metric('Monthly recurring (MRR)', _money(r['mrr'] as num? ?? 0, cur), Icons.autorenew, 1),
              _metric('Paying workspaces', '${(counts['active'] ?? 0) + (counts['past_due'] ?? 0)}', Icons.storefront_outlined, 2),
              _metric('On trial', '${counts['trialing'] ?? 0}', Icons.hourglass_bottom_outlined, 3),
            ]),
            const SizedBox(height: 8),
            Text('Also: ${counts['complimentary'] ?? 0} complimentary · ${counts['expired'] ?? 0} expired · ${counts['past_due'] ?? 0} payment overdue. '
                '"Paying" counts active plans, including free plans.', style: const TextStyle(color: AppColors.muted, fontSize: 12.5)),
            const SizedBox(height: 24),
            if (months.isNotEmpty) ...[
              const SectionTitle('By month'),
              AppCard(
                child: Column(children: [
                  for (final k in (months.keys.toList()..sort((a, b) => b.compareTo(a))))
                    KV(k.isEmpty ? 'Unknown' : k, _money(months[k] as num, cur)),
                ]),
              ),
              const SizedBox(height: 24),
            ],
            const SectionTitle('Recent payments'),
            if (recent.isEmpty)
              const AppCard(child: Text('No payments yet.', style: TextStyle(color: AppColors.muted)))
            else
              AppCard(
                padding: EdgeInsets.zero,
                child: Column(children: [
                  for (final p in recent)
                    ListTile(
                      leading: const Icon(Icons.receipt_long_outlined, color: AppColors.primary),
                      title: Text('${p['currency']} ${((p['amount'] as num?) ?? 0).toStringAsFixed(2)} · ${p['gateway'] == 'razorpay' ? 'Razorpay' : 'Stripe'}${p['mode'] == 'test' ? ' (test)' : ''}'),
                      subtitle: Text('${p['number'] ?? ''} · workspace ${p['workspaceId']}'),
                      trailing: Text(Fmt.date(DateTime.tryParse('${p['paidAt'] ?? ''}')?.toLocal())),
                    ),
                ]),
              ),
          ],
        ]);
      },
    );
  }

  Widget _metric(String label, String value, IconData icon, int i) => AppCard(
        child: Row(children: [
          Container(
            width: 40,
            height: 40,
            decoration: BoxDecoration(color: AppColors.primarySoft, borderRadius: BorderRadius.circular(10)),
            child: Icon(icon, color: AppColors.primary, size: 20),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(label, style: const TextStyle(color: AppColors.muted, fontSize: 12.5)),
              Text(value, style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 18)),
            ]),
          ),
        ]),
      ).pop(i);
}

// ---------------------------------------------------------------- Plans
class _PlansTab extends StatelessWidget {
  final Map<String, dynamic> data;
  final VoidCallback reload;
  const _PlansTab({required this.data, required this.reload});

  @override
  Widget build(BuildContext context) {
    final plans = _plans(data);
    final cfg = _map(data['config']);
    final cur = (cfg['currency'] ?? 'INR').toString();
    return PageBody(children: [
      Row(children: [
        Expanded(child: SectionTitle('Plans', subtitle: 'Prices in $cur. Limits are enforced on the server for every workspace on the plan.')),
        FilledButton.icon(onPressed: () => _edit(context, null, cur), icon: const Icon(Icons.add, size: 18), label: const Text('New plan')),
      ]),
      if (plans.isEmpty)
        EmptyState(
          icon: Icons.workspace_premium_outlined,
          title: 'No plans yet',
          message: 'Create a free plan (used after trials end) and one or more paid plans.',
          actionLabel: 'New plan',
          onAction: () => _edit(context, null, cur),
        )
      else
        for (var i = 0; i < plans.length; i++) ...[
          _row(context, plans[i], cfg, cur).enter(i),
          const SizedBox(height: 12),
        ],
    ]);
  }

  Widget _row(BuildContext context, Plan p, Map<String, dynamic> cfg, String cur) {
    final tags = [
      if (cfg['trialPlanId'] == p.id) 'Trial plan',
      if (cfg['fallbackPlanId'] == p.id) 'After trials',
      if (!p.active) 'Archived',
    ];
    return AppCard(
      child: Row(children: [
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              Text(p.name, style: Theme.of(context).textTheme.titleMedium),
              for (final t in tags) Padding(padding: const EdgeInsets.only(left: 8), child: StatusPill(t == 'Archived' ? 'inactive' : 'scheduled', label: t)),
            ]),
            const SizedBox(height: 4),
            Text(
              [
                p.free ? 'Free' : '${p.monthly > 0 ? planPrice(p.monthly, cur, 'month') : 'no monthly'} · ${p.yearly > 0 ? planPrice(p.yearly, cur, 'year') : 'no yearly'}',
                limitText(p.limits.members, 'team member'),
                limitText(p.limits.products, 'product'),
                p.onlineStore ? 'online store' : 'no online store',
                p.onlinePayments ? 'online payments' : 'no online payments',
                '${p.workspaces} workspace${p.workspaces == 1 ? '' : 's'}',
              ].join(' · '),
              style: const TextStyle(color: AppColors.muted, fontSize: 13),
            ),
          ]),
        ),
        IconButton(tooltip: 'Edit', onPressed: () => _edit(context, p, cur), icon: const Icon(Icons.edit_outlined)),
        IconButton(tooltip: p.workspaces > 0 ? 'Archive' : 'Delete', onPressed: () => _delete(context, p), icon: const Icon(Icons.delete_outline, color: AppColors.danger)),
      ]),
    );
  }

  Future<void> _delete(BuildContext context, Plan p) async {
    final ok = await confirmDialog(context,
        title: p.workspaces > 0 ? 'Archive ${p.name}?' : 'Delete ${p.name}?',
        message: p.workspaces > 0
            ? '${p.workspaces} workspace${p.workspaces == 1 ? ' is' : 's are'} on this plan, so it is archived: they keep it, but nobody can choose it any more.'
            : 'The plan is removed. No workspace uses it.',
        confirmLabel: p.workspaces > 0 ? 'Archive' : 'Delete',
        danger: true);
    if (!ok) return;
    try {
      final r = await PlatformBilling.call('deletePlan', {'planId': p.id});
      if (context.mounted) toast(context, r['archived'] == true ? '${p.name} archived' : '${p.name} deleted');
      reload();
    } catch (e) {
      if (context.mounted) toast(context, friendlyError(e), error: true);
    }
  }

  Future<void> _edit(BuildContext context, Plan? p, String cur) async {
    final name = TextEditingController(text: p?.name ?? '');
    final desc = TextEditingController(text: p?.description ?? '');
    final monthly = TextEditingController(text: p == null ? '' : _num(p.monthly));
    final yearly = TextEditingController(text: p == null ? '' : _num(p.yearly));
    final members = TextEditingController(text: p == null || p.limits.members < 0 ? '' : '${p.limits.members}');
    final products = TextEditingController(text: p == null || p.limits.products < 0 ? '' : '${p.limits.products}');
    final sort = TextEditingController(text: '${p?.sort ?? 0}');
    final highlights = TextEditingController(text: (p?.highlights ?? []).join('\n'));
    var store = p?.onlineStore ?? true;
    var pay = p?.onlinePayments ?? true;
    var active = p?.active ?? true;
    final digits = [FilteringTextInputFormatter.allow(RegExp(r'[0-9.]'))];
    final ints = [FilteringTextInputFormatter.digitsOnly];
    final ok = await formDialog(
      context: context,
      title: p == null ? 'New plan' : 'Edit ${p.name}',
      width: 600,
      body: (c, setS) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
        Field(label: 'Plan name', controller: name, required: true, maxLength: 60),
        const SizedBox(height: 8),
        Field(label: 'Short description', controller: desc, maxLength: 300),
        const SizedBox(height: 8),
        FieldGrid(children: [
          Field(label: 'Monthly price ($cur)', controller: monthly, hint: '0 = no monthly option', keyboardType: TextInputType.number, inputFormatters: digits),
          Field(label: 'Yearly price ($cur)', controller: yearly, hint: '0 = no yearly option', keyboardType: TextInputType.number, inputFormatters: digits),
        ]),
        const SizedBox(height: 4),
        const Text('Set both prices to 0 for a free plan.', style: TextStyle(color: AppColors.muted, fontSize: 12)),
        const SizedBox(height: 12),
        FieldGrid(children: [
          Field(label: 'Team members', controller: members, hint: 'Empty = unlimited', keyboardType: TextInputType.number, inputFormatters: ints),
          Field(label: 'Products', controller: products, hint: 'Empty = unlimited', keyboardType: TextInputType.number, inputFormatters: ints),
        ]),
        const SizedBox(height: 8),
        SwitchTile(value: store, title: 'Online store bookings', subtitle: 'Customers can book through the store page.', onChanged: (v) => setS(() => store = v)),
        SwitchTile(value: pay, title: 'Online payments', subtitle: 'Customers can pay online with the business\'s own gateway.', onChanged: (v) => setS(() => pay = v)),
        SwitchTile(value: active, title: 'Offered to workspaces', subtitle: 'Turn off to archive the plan.', onChanged: (v) => setS(() => active = v)),
        const SizedBox(height: 8),
        Field(label: 'Extra highlights (one per line)', controller: highlights, maxLines: 4, hint: 'Priority support'),
        const SizedBox(height: 8),
        Field(label: 'Order on the plans page', controller: sort, keyboardType: TextInputType.number, inputFormatters: ints),
        if (p != null && p.workspaces > 0) ...[
          const SizedBox(height: 8),
          InfoBanner('New limits and features apply at once to the ${p.workspaces} workspace${p.workspaces == 1 ? '' : 's'} on this plan. '
              'A new price applies to new subscriptions; existing ones keep their price.', tone: Tone.warning),
        ],
      ]),
      onSave: () async {
        int? lim(String t) => t.trim().isEmpty ? null : int.parse(t.trim());
        final plan = Plan(
          id: p?.id ?? '',
          name: name.text.trim(),
          description: desc.text.trim(),
          active: active,
          sort: int.tryParse(sort.text) ?? 0,
          monthly: num.tryParse(monthly.text.trim()) ?? 0,
          yearly: num.tryParse(yearly.text.trim()) ?? 0,
          limits: PlanLimits(members: lim(members.text) ?? -1, products: lim(products.text) ?? -1),
          onlineStore: store,
          onlinePayments: pay,
          highlights: highlights.text.split('\n').map((e) => e.trim()).where((e) => e.isNotEmpty).toList(),
        );
        await PlatformBilling.call('savePlan', {'plan': plan.toMap()});
      },
    );
    for (final c in [name, desc, monthly, yearly, members, products, sort, highlights]) {
      c.dispose();
    }
    if (ok) {
      if (context.mounted) toast(context, 'Plan saved');
      reload();
    }
  }

  static String _num(num v) => v == v.roundToDouble() ? v.toInt().toString() : v.toString();
}

// ---------------------------------------------------------------- Workspaces
DateTime? _dt(Object? v) => DateTime.tryParse('${v ?? ''}')?.toLocal();
String _gw(Object? g) => switch ('$g') { 'razorpay' => 'Razorpay', 'stripe' => 'Stripe', _ => '—' };
String _days(int n) => n == 1 ? '1 day left' : '$n days left';

/// The groups the platform owner filters workspaces by, with what each one means.
const _groups = <(String, String, String, String)>[
  ('paying', 'Paying', 'Pays for a plan through your gateway. The plan renews automatically every month or year until the owner cancels it.', 'active'),
  ('free', 'Free plan', 'On your free plan. No payments are taken and the free plan\'s limits apply.', 'active'),
  ('trial', 'On trial', 'Trying a plan for free. When the trial ends the owner must choose a paid plan, or the workspace moves to the free plan.', 'scheduled'),
  ('comp', 'Complimentary', 'Full access you gave (or given automatically to workspaces that existed before subscriptions were switched on). No limits, no payments.', 'active'),
  ('overdue', 'Payment overdue', 'A renewal payment failed. The gateway retries it and the workspace keeps working meanwhile; if every retry fails the plan ends.', 'needs_attention'),
  ('expired', 'Expired · read-only', 'No plan. Everything is kept and can be viewed, but nothing new can be added until the owner chooses a plan.', 'failed'),
  ('none', 'No plan record', 'No plan record yet, for example a workspace made while subscriptions were off. It works without limits.', 'inactive'),
];

/// Why a plan changed, as the server records it.
String _reason(Object? r) => switch ('${r ?? ''}') {
      'subscription_ended' => 'The paid plan ended (cancelled, or every renewal payment failed)',
      'trial_ended' => 'The free trial ended without a paid plan',
      'trial_already_used' => 'No trial: this owner already had one',
      'no_trial' => 'No trial is offered',
      'platform_admin' => 'Changed by you in Platform admin',
      'existing_workspace' => 'It existed before subscriptions were switched on',
      '' => '',
      final s => Fmt.label(s),
    };

String _statusWord(Object? s) => switch ('${s ?? ''}') {
      'trialing' => 'Trial',
      'active' => 'Active',
      'past_due' => 'Payment overdue',
      'expired' => 'Expired',
      'complimentary' => 'Complimentary',
      '' => 'Created',
      final v => Fmt.label(v),
    };

/// One workspace's plan as the platform owner sees it (`adminBilling` on the server).
class _AdminPlan {
  final Map<String, dynamic> raw;
  final BillingState? b;
  _AdminPlan(Map<String, dynamic>? m)
      : raw = m ?? const {},
        b = m == null ? null : BillingState.fromServer(m);

  DateTime? at(String k) => _dt(raw[k]);
  String? text(String k) {
    final v = raw[k];
    return v == null || '$v'.isEmpty ? null : '$v';
  }

  String get group {
    final x = b;
    if (x == null) return 'none';
    if (x.status == 'past_due') return 'overdue';
    if (x.complimentary) return 'comp';
    if (x.trialing) return x.active ? 'trial' : 'expired';
    if (x.status == 'active') return x.hasSubscription ? 'paying' : 'free';
    return 'expired';
  }

  bool get paying => b != null && b!.hasSubscription && const ['active', 'past_due'].contains(b!.status);

  /// An expired workspace has no plan, whatever an older record still says.
  String get planName => b == null || b!.status == 'expired' ? '' : b!.planName;

  String price(String cur) {
    final x = b;
    if (x == null) return '';
    if (group == 'free') return x.planName.trim().toLowerCase() == 'free' ? '' : 'Free';
    if (x.amount > 0 && x.interval != null) return planPrice(x.amount, x.currency ?? cur, x.interval!);
    return '';
  }

  /// When the current status began; older records only have the time of their last change.
  (String, DateTime?) get since =>
      at('statusSince') != null ? ('Since', at('statusSince')) : ('Last changed', at('updatedAt'));

  /// The date that matters most now: renewal, end, trial end or when it lapsed.
  (String, String)? get keyDate {
    final x = b;
    if (x == null) return null;
    switch (group) {
      case 'paying':
        if (x.currentPeriodEnd == null) return null;
        return (x.cancelAtPeriodEnd ? 'Ends on' : 'Renews on', '${Fmt.date(x.currentPeriodEnd)} · ${_days(x.periodDaysLeft)}');
      case 'overdue':
        return ('Renewal was due', Fmt.date(x.currentPeriodEnd));
      case 'trial':
        return ('Trial ends', '${Fmt.date(x.trialEndsAt)} · ${_days(x.trialDaysLeft)}');
      case 'expired':
        if (x.trialing) return ('Trial ended', Fmt.date(x.trialEndsAt));
        final (l, d) = since;
        return (l == 'Since' ? 'Expired on' : l, Fmt.date(d));
      default:
        final (l, d) = since;
        return d == null ? null : (l, Fmt.date(d));
    }
  }

  /// A plain sentence: what the workspace has, what happens next.
  String describe(String cur) {
    final x = b;
    if (x == null) return _groups.last.$3;
    final plan = planName.isEmpty ? 'its plan' : planName;
    final gw = _gw(x.gateway);
    final method = text('paymentMethod');
    switch (group) {
      case 'paying':
        if (x.cancelAtPeriodEnd) {
          return 'The owner cancelled. It keeps $plan until ${Fmt.date(x.currentPeriodEnd)}, then moves to the free plan '
              '(or becomes read-only if there is none). It will not renew.';
        }
        return 'Pays ${price(cur)} for $plan through $gw${method != null ? ' with $method' : ''}. '
            'Renews automatically on ${Fmt.date(x.currentPeriodEnd)}.';
      case 'overdue':
        return 'The renewal payment for $plan failed. $gw retries it; the workspace keeps working meanwhile. If every retry fails, the plan ends.';
      case 'free':
        return 'On the free plan ($plan). No payments are taken; the free plan\'s limits apply.';
      case 'trial':
        return 'Free trial of $plan until ${Fmt.date(x.trialEndsAt)}. Then the owner must choose a paid plan, or it moves to the free plan.';
      case 'comp':
        return text('compReason') == 'existing_workspace'
            ? 'Complimentary access, given automatically because it existed before subscriptions were switched on. No limits and no payments until you change it.'
            : 'Complimentary access given by you. No limits and no payments until you change it.';
      default:
        if (x.trialing) return 'The free trial of $plan ended on ${Fmt.date(x.trialEndsAt)} and no plan was chosen. It is read-only until the owner chooses a plan.';
        final why = _reason(text('endedReason'));
        return 'No active plan${why.isEmpty ? '' : ': ${why[0].toLowerCase()}${why.substring(1)}'}. '
            'It is read-only: everything is kept, but nothing new can be added until the owner chooses a plan.';
    }
  }
}

String _usage(Map<String, dynamic> u, String key, int limit, String noun) {
  final n = u[key] is num ? (u[key] as num).toInt() : 0;
  return '$n / ${limit < 0 ? '∞' : limit} ${noun}s';
}

class _WorkspacesTab extends StatefulWidget {
  final Map<String, dynamic> data;
  const _WorkspacesTab({required this.data});

  @override
  State<_WorkspacesTab> createState() => _WorkspacesTabState();
}

class _WorkspacesTabState extends State<_WorkspacesTab> {
  late Future<Map<String, dynamic>> _list = PlatformBilling.call('workspaces');
  String _q = '';
  String _group = 'all';

  String get _cur => (_map(widget.data['config'])['currency'] ?? 'INR').toString();

  void _reload() => setState(() => _list = PlatformBilling.call('workspaces'));

  Future<void> _set(Map<String, dynamic> w, String mode) async {
    final plans = _plans(widget.data).where((p) => p.active).toList();
    final days = TextEditingController(text: '14');
    var planId = _map(widget.data['config'])['trialPlanId']?.toString() ?? (plans.isNotEmpty ? plans.first.id : null);
    if (planId != null && !plans.any((p) => p.id == planId)) planId = plans.isNotEmpty ? plans.first.id : null;
    final name = w['name'] ?? 'this workspace';
    final ok = await formDialog(
      context: context,
      title: switch (mode) {
        'complimentary' => 'Give $name complimentary access?',
        'trial' => 'Start a trial for $name',
        _ => 'End access for $name?',
      },
      saveLabel: switch (mode) { 'complimentary' => 'Give access', 'trial' => 'Start trial', _ => 'End access' },
      body: (c, setS) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
        if (mode == 'complimentary') const Text('No limits and no payments, until you change it here.'),
        if (mode == 'end') const Text('The workspace moves to the free plan, or becomes read-only if there is none. Nothing is deleted.'),
        if (mode == 'trial') ...[
          DropdownX<String>(label: 'Plan during the trial', value: planId, items: {for (final p in plans) p.id: p.name}, onChanged: (v) => setS(() => planId = v)),
          const SizedBox(height: 12),
          Field(label: 'Days', controller: days, required: true, keyboardType: TextInputType.number, inputFormatters: [FilteringTextInputFormatter.digitsOnly]),
        ],
      ]),
      onSave: () => PlatformBilling.call('setWorkspace', {
        'workspaceId': w['id'],
        'mode': mode,
        if (mode == 'trial') 'days': int.tryParse(days.text) ?? 0,
        if (mode == 'trial') 'planId': planId,
      }),
    );
    days.dispose();
    if (ok) {
      if (mounted) toast(context, 'Workspace updated');
      _reload();
    }
  }

  @override
  Widget build(BuildContext context) {
    return FutureBuilder<Map<String, dynamic>>(
      future: _list,
      builder: (context, snap) {
        if (snap.hasError) return PageBody(children: [InfoBanner(friendlyError(snap.error!), tone: Tone.danger, actionLabel: 'Try again', onAction: _reload)]);
        if (!snap.hasData) return const PageBody(children: [LoadingView()]);
        final all = (snap.data!['workspaces'] as List? ?? []).map((e) => _map(e)).toList();
        final plans = {for (final w in all) w['id']: _AdminPlan(w['billing'] is Map ? _map(w['billing']) : null)};
        final counts = <String, int>{};
        for (final p in plans.values) {
          counts[p.group] = (counts[p.group] ?? 0) + 1;
        }
        final q = _q.toLowerCase();
        final rows = all
            .where((w) => _group == 'all' || plans[w['id']]!.group == _group)
            .where((w) => q.isEmpty || '${w['name']} ${w['ownerEmail']} ${w['ownerName']} ${w['slug']} ${plans[w['id']]!.planName}'.toLowerCase().contains(q))
            .toList();
        return PageBody(children: [
          LayoutBuilder(
            builder: (context, c) {
              final title = SectionTitle('Workspaces (${all.length})',
                  subtitle: 'Every rental business on the platform: its plan, important dates, how it pays and what it uses. Click a workspace for the full record.');
              final search = SearchField(onChanged: (v) => setState(() => _q = v), hint: 'Search name, owner or plan');
              if (c.maxWidth < 720) return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [title, const SizedBox(height: 8), search]);
              return Row(crossAxisAlignment: CrossAxisAlignment.start, children: [Expanded(child: title), const SizedBox(width: 16), search]);
            },
          ),
          const SizedBox(height: 12),
          Wrap(spacing: 8, runSpacing: 8, children: [
            _chip('all', 'All', all.length),
            for (final g in _groups)
              if ((counts[g.$1] ?? 0) > 0 || g.$1 != 'none') _chip(g.$1, g.$2, counts[g.$1] ?? 0),
          ]),
          const SizedBox(height: 12),
          _legend(),
          const SizedBox(height: 16),
          AppCard(
            padding: EdgeInsets.zero,
            child: Column(children: [
              if (rows.isEmpty)
                Padding(
                  padding: const EdgeInsets.all(20),
                  child: Text(_group == 'all' && q.isEmpty ? 'No workspaces yet.' : 'No workspaces match.', style: const TextStyle(color: AppColors.muted)),
                ),
              for (var i = 0; i < rows.length; i++) _row(rows[i], plans[rows[i]['id']]!, i == rows.length - 1),
            ]),
          ),
          const SizedBox(height: 24),
        ]);
      },
    );
  }

  Widget _chip(String key, String label, int n) => ChoiceChip(
        label: Text('$label · $n'),
        selected: _group == key,
        onSelected: (_) => setState(() => _group = key),
      );

  Widget _legend() => AppCard(
        padding: EdgeInsets.zero,
        child: Theme(
          data: Theme.of(context).copyWith(dividerColor: Colors.transparent),
          child: ExpansionTile(
            leading: const Icon(Icons.help_outline, color: AppColors.primary),
            title: const Text('What the statuses and dates mean', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 14)),
            childrenPadding: const EdgeInsets.fromLTRB(18, 0, 18, 16),
            expandedCrossAxisAlignment: CrossAxisAlignment.start,
            children: [
              for (final g in _groups)
                Padding(
                  padding: const EdgeInsets.only(bottom: 10),
                  child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    SizedBox(width: 170, child: Align(alignment: Alignment.centerLeft, child: StatusPill(g.$4, label: g.$2))),
                    Expanded(child: Text(g.$3, style: const TextStyle(color: AppColors.inkSoft, fontSize: 13))),
                  ]),
                ),
              const Divider(),
              const SizedBox(height: 6),
              for (final (k, v) in const [
                ('Bought on', 'When the owner first paid for the current subscription.'),
                ('Renews on', 'The next automatic payment. The plan continues unless the owner cancels before then.'),
                ('Ends on', 'The owner cancelled: the plan stays until this date and does not renew.'),
                ('Trial ends', 'The last day of the free trial.'),
                ('Payment method', 'Card, UPI, netbanking or wallet used for the last payment, as the gateway reports it.'),
                ('Since / Last changed', 'When the current status began. Records from before this was tracked show when they last changed instead.'),
              ])
                Padding(
                  padding: const EdgeInsets.only(bottom: 6),
                  child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    SizedBox(width: 170, child: Text(k, style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13))),
                    Expanded(child: Text(v, style: const TextStyle(color: AppColors.inkSoft, fontSize: 13))),
                  ]),
                ),
            ],
          ),
        ),
      );

  Widget _row(Map<String, dynamic> w, _AdminPlan p, bool last) {
    final b = p.b;
    final u = _map(w['usage']);
    final paid = _map(w['paid']);
    final key = p.keyDate;
    final method = p.text('paymentMethod');
    final bought = p.at('subscribedAt');
    final lastPaid = p.at('lastPaymentAt');
    const muted = TextStyle(color: AppColors.muted, fontSize: 12.5);
    final groupLabel = _groups.firstWhere((g) => g.$1 == p.group).$2;

    final who = Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text('${w['name']}', style: const TextStyle(fontWeight: FontWeight.w700)),
      if ('${w['ownerName'] ?? ''}'.isNotEmpty) Text('${w['ownerName']}', style: const TextStyle(fontSize: 12.5)),
      Text('${w['ownerEmail'] ?? ''}', style: muted, overflow: TextOverflow.ellipsis),
      Text('Joined ${Fmt.date(_dt(w['createdAt']))}', style: muted),
    ]);

    final plan = Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Wrap(spacing: 8, runSpacing: 4, crossAxisAlignment: WrapCrossAlignment.center, children: [
        StatusPill(_groups.firstWhere((g) => g.$1 == p.group).$4, label: b == null ? groupLabel : b.statusLabel),
        if (p.planName.isNotEmpty) Text(p.planName, style: const TextStyle(fontWeight: FontWeight.w600)),
        if (p.price(_cur).isNotEmpty) Text(p.price(_cur), style: const TextStyle(color: AppColors.inkSoft, fontSize: 12.5)),
      ]),
      const SizedBox(height: 4),
      if (key != null) Text('${key.$1}: ${key.$2}', style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600)),
      if (bought != null) Text('Bought on ${Fmt.date(bought)}', style: muted),
    ]);

    final pay = Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Row(children: [
        Icon(method == null ? Icons.credit_card_off_outlined : Icons.credit_card, size: 15, color: AppColors.muted),
        const SizedBox(width: 6),
        Flexible(child: Text(method ?? (p.paying ? 'Method not reported yet' : 'No payment method'), style: const TextStyle(fontSize: 12.5), overflow: TextOverflow.ellipsis)),
      ]),
      if (b?.gateway != null) Text('${_gw(b!.gateway)} · ${b.interval == 'year' ? 'yearly' : 'monthly'}', style: muted),
      if (lastPaid != null)
        Text('Last paid ${_money(p.raw['lastPaymentAmount'] as num? ?? 0, p.text('lastPaymentCurrency') ?? _cur)} on ${Fmt.date(lastPaid)}', style: muted),
      if ((paid['count'] as num? ?? 0) > 0)
        Text('${_count(paid['count'], 'payment')}${(paid['live'] as num? ?? 0) > 0 ? ' · ${_money(paid['live'] as num, '${paid['currency'] ?? _cur}')} received' : ' · test only'}', style: muted),
    ]);

    final use = Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text(_usage(u, 'members', b?.limits.members ?? -1, 'member'), style: const TextStyle(fontSize: 12.5)),
      Text(_usage(u, 'products', b?.limits.products ?? -1, 'product'), style: const TextStyle(fontSize: 12.5)),
    ]);

    final menu = PopupMenuButton<String>(
      tooltip: 'Change plan access',
      onSelected: (m) => m == 'details' ? _details(w) : _set(w, m),
      itemBuilder: (_) => [
        const PopupMenuItem(value: 'details', child: Text('View full details')),
        const PopupMenuDivider(),
        PopupMenuItem(value: 'complimentary', enabled: !p.paying, child: const Text('Give complimentary access')),
        PopupMenuItem(value: 'trial', enabled: !p.paying, child: const Text('Start or extend a trial')),
        PopupMenuItem(value: 'end', enabled: !p.paying && b != null, child: const Text('End access (free plan or read-only)')),
      ],
    );

    return Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: () => _details(w),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 14),
          decoration: BoxDecoration(border: last ? null : const Border(bottom: BorderSide(color: AppColors.border))),
          child: LayoutBuilder(builder: (context, c) {
            if (c.maxWidth < 760) {
              return Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Expanded(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    who, const SizedBox(height: 8), plan, const SizedBox(height: 8), pay, const SizedBox(height: 8), use,
                  ]),
                ),
                menu,
              ]);
            }
            return Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Expanded(flex: 4, child: who),
              const SizedBox(width: 12),
              Expanded(flex: 5, child: plan),
              const SizedBox(width: 12),
              Expanded(flex: 4, child: pay),
              const SizedBox(width: 12),
              Expanded(flex: 3, child: use),
              menu,
            ]);
          }),
        ),
      ),
    );
  }

  Future<void> _details(Map<String, dynamic> w) async {
    final changed = await showDialog<bool>(context: context, builder: (_) => _WorkspaceDetails(workspace: w, cur: _cur, plans: _plans(widget.data), onAction: (m) => _set(w, m)));
    if (changed == true) _reload();
  }
}

/// The full record of one workspace: plan and dates, payments, usage and plan history.
class _WorkspaceDetails extends StatefulWidget {
  final Map<String, dynamic> workspace;
  final String cur;
  final List<Plan> plans;
  final Future<void> Function(String mode) onAction;
  const _WorkspaceDetails({required this.workspace, required this.cur, required this.plans, required this.onAction});

  @override
  State<_WorkspaceDetails> createState() => _WorkspaceDetailsState();
}

class _WorkspaceDetailsState extends State<_WorkspaceDetails> {
  late final Future<Map<String, dynamic>> _data = PlatformBilling.call('workspace', {'workspaceId': widget.workspace['id']});

  @override
  Widget build(BuildContext context) {
    final size = MediaQuery.sizeOf(context);
    return Dialog(
      insetPadding: const EdgeInsets.all(20),
      child: ConstrainedBox(
        constraints: BoxConstraints(maxWidth: 820, maxHeight: size.height * 0.9),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(24, 18, 12, 8),
            child: Row(children: [
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text('${widget.workspace['name']}', style: Theme.of(context).textTheme.titleLarge),
                  const Text('Workspace record for the platform owner', style: TextStyle(color: AppColors.muted, fontSize: 12.5)),
                ]),
              ),
              IconButton(tooltip: 'Close', onPressed: () => Navigator.pop(context), icon: const Icon(Icons.close)),
            ]),
          ),
          const Divider(height: 1),
          Flexible(
            child: FutureBuilder<Map<String, dynamic>>(
              future: _data,
              builder: (context, snap) {
                if (snap.hasError) return Padding(padding: const EdgeInsets.all(24), child: InfoBanner(friendlyError(snap.error!), tone: Tone.danger));
                if (!snap.hasData) return const Padding(padding: EdgeInsets.all(24), child: LoadingView(rows: 4));
                return SingleChildScrollView(padding: const EdgeInsets.fromLTRB(24, 16, 24, 24), child: _body(snap.data!));
              },
            ),
          ),
        ]),
      ),
    );
  }

  Widget _body(Map<String, dynamic> d) {
    final ws = _map(d['workspace']);
    final owner = _map(ws['owner']);
    final p = _AdminPlan(d['billing'] is Map ? _map(d['billing']) : null);
    final b = p.b;
    final u = _map(d['usage']);
    final paid = _map(d['paid']);
    final invoices = (d['invoices'] as List? ?? []).map(_map).toList();
    final history = (d['history'] as List? ?? []).map(_map).toList();
    final cur = '${paid['currency'] ?? b?.currency ?? widget.cur}';
    final group = _groups.firstWhere((g) => g.$1 == p.group);
    final pending = b?.pendingPlanId == null ? null : widget.plans.where((x) => x.id == b!.pendingPlanId).map((x) => x.name).firstOrNull;
    final (sinceLabel, since) = p.since;
    final periodStart = p.at('currentPeriodStart');

    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      // Status at a glance.
      Container(
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(color: AppColors.bg, borderRadius: BorderRadius.circular(12)),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Wrap(spacing: 10, runSpacing: 6, crossAxisAlignment: WrapCrossAlignment.center, children: [
            StatusPill(group.$4, label: b == null ? group.$2 : b.statusLabel),
            if (p.planName.isNotEmpty) Text(p.planName, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
            if (p.price(widget.cur).isNotEmpty) Text(p.price(widget.cur), style: const TextStyle(color: AppColors.inkSoft)),
          ]),
          const SizedBox(height: 8),
          Text(p.describe(widget.cur), style: const TextStyle(color: AppColors.inkSoft, height: 1.4)),
        ]),
      ),
      const SizedBox(height: 8),
      Wrap(spacing: 8, runSpacing: 8, children: [
        OutlinedButton(onPressed: p.paying ? null : () => _act('complimentary'), child: const Text('Give complimentary access')),
        OutlinedButton(onPressed: p.paying ? null : () => _act('trial'), child: const Text('Start or extend a trial')),
        OutlinedButton(onPressed: p.paying || b == null ? null : () => _act('end'), child: const Text('End access')),
      ]),
      if (p.paying)
        const Padding(
          padding: EdgeInsets.only(top: 6),
          child: Text('These are off while the workspace pays for a plan: only the owner can cancel a paid subscription.', style: TextStyle(color: AppColors.muted, fontSize: 12)),
        ),
      const SizedBox(height: 20),
      _section('Workspace', [
        _Fact('Name', '${ws['name'] ?? ''}'),
        _Fact('Owner', [if ('${owner['name'] ?? ''}'.isNotEmpty) owner['name'], owner['email'] ?? '—'].join(' · ')),
        _Fact('Store address', '${ws['slug'] ?? ''}'.isEmpty ? '—' : '/${ws['slug']}'),
        _Fact('Joined', Fmt.dateTime(_dt(ws['createdAt']))),
        _Fact('Workspace ID', '${ws['id']}', mono: true),
      ]),
      _section('Plan and dates', [
        _Fact('Status', b == null ? group.$2 : b.statusLabel, hint: group.$3),
        _Fact(sinceLabel, Fmt.dateTime(since), hint: sinceLabel == 'Since' ? 'When the current status began.' : 'This record is older than status tracking; this is when it last changed.'),
        _Fact('Plan', p.planName.isEmpty ? '—' : p.planName),
        if (p.at('planSince') != null) _Fact('On this plan since', Fmt.dateTime(p.at('planSince'))),
        _Fact('Price', p.price(widget.cur).isEmpty ? '—' : p.price(widget.cur)),
        if (b?.interval != null) _Fact('Billing cycle', b!.interval == 'year' ? 'Yearly' : 'Monthly'),
        if (p.at('subscribedAt') != null) _Fact('Bought on', Fmt.dateTime(p.at('subscribedAt')), hint: 'When the owner first paid for this subscription.'),
        if (b?.trialEndsAt != null) _Fact(b!.active && b.trialing ? 'Trial ends' : 'Trial ended', '${Fmt.date(b.trialEndsAt)}${b.trialing && b.active ? ' · ${_days(b.trialDaysLeft)}' : ''}'),
        if (b?.currentPeriodEnd != null) ...[
          _Fact('Current period', '${periodStart == null ? '' : '${Fmt.date(periodStart)} – '}${Fmt.date(b!.currentPeriodEnd)}', hint: 'The time already paid for.'),
          _Fact(b.cancelAtPeriodEnd ? 'Ends on (expiry)' : 'Renews on (next payment)', '${Fmt.date(b.currentPeriodEnd)} · ${_days(b.periodDaysLeft)}',
              hint: b.cancelAtPeriodEnd ? 'Cancelled: the plan stays until this date and does not renew.' : 'The gateway charges the saved payment method automatically.'),
        ],
        if (pending != null) _Fact('Scheduled change', 'Moves to $pending at the end of the current period'),
        if (p.text('endedReason') != null && p.group == 'expired') _Fact('Why it ended', _reason(p.text('endedReason'))),
        if (p.text('compReason') != null && p.group == 'comp') _Fact('Why complimentary', _reason(p.text('compReason'))),
      ]),
      _section('Payment', [
        _Fact('Gateway', b?.gateway == null ? 'None' : _gw(b!.gateway), hint: b?.gateway == null ? 'No paid subscription.' : 'Plan fees go to your ${_gw(b!.gateway)} account.'),
        _Fact('Payment method', p.text('paymentMethod') ?? '—', hint: p.text('paymentMethod') == null && p.paying ? 'Shown after the next payment the gateway reports.' : null),
        if (p.at('lastPaymentAt') != null)
          _Fact('Last payment', '${_money(p.raw['lastPaymentAmount'] as num? ?? 0, p.text('lastPaymentCurrency') ?? cur)} on ${Fmt.dateTime(p.at('lastPaymentAt'))}'),
        _Fact('Total received', _money(paid['live'] as num? ?? 0, cur), hint: 'Live payments only.'),
        if ((paid['test'] as num? ?? 0) > 0) _Fact('Test payments', _money(paid['test'] as num, cur), hint: 'Made with test keys: no real money moved.'),
        if (paid['mode'] != null) _Fact('Gateway mode', paid['mode'] == 'live' ? 'Live' : 'Test'),
        if (p.text('subscriptionId') != null) _Fact('Subscription ID', p.text('subscriptionId')!, mono: true, hint: 'Search this in your gateway dashboard.'),
        if (p.text('customerId') != null) _Fact('Customer ID', p.text('customerId')!, mono: true),
      ]),
      _section('Usage and features', [
        _Fact('Team members', _usage(u, 'members', b?.limits.members ?? -1, 'member').replaceAll(' members', ''), hint: '∞ means no limit.'),
        _Fact('Products', _usage(u, 'products', b?.limits.products ?? -1, 'product').replaceAll(' products', '')),
        _Fact('Online store bookings', b == null || b.onlineStore ? 'Included' : 'Not in this plan'),
        _Fact('Online payments', b == null || b.onlinePayments ? 'Included' : 'Not in this plan'),
        _Fact('Can add and edit', b == null || b.active ? 'Yes' : 'No: read-only until a plan is chosen'),
      ]),
      const SizedBox(height: 4),
      const MiniHeading('Payments'),
      const SizedBox(height: 8),
      if (invoices.isEmpty)
        const Text('No payments yet.', style: TextStyle(color: AppColors.muted))
      else
        for (final i in invoices) _invoice(i),
      const SizedBox(height: 20),
      const MiniHeading('Plan history'),
      const SizedBox(height: 4),
      const Text('Every change of status or plan, newest first.', style: TextStyle(color: AppColors.muted, fontSize: 12)),
      const SizedBox(height: 8),
      if (history.isEmpty)
        const Text('No changes recorded yet. Changes are recorded from now on.', style: TextStyle(color: AppColors.muted))
      else
        for (final h in history) _history(h),
    ]);
  }

  Future<void> _act(String mode) async {
    Navigator.pop(context, false);
    await widget.onAction(mode);
  }

  Widget _section(String title, List<Widget> facts) => Padding(
        padding: const EdgeInsets.only(bottom: 20),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          MiniHeading(title),
          const SizedBox(height: 6),
          AppCard(padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8), child: Column(children: facts)),
        ]),
      );

  Widget _invoice(Map<String, dynamic> i) {
    final ok = i['status'] == 'paid';
    final url = '${i['url'] ?? ''}';
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      decoration: BoxDecoration(border: Border.all(color: AppColors.border), borderRadius: BorderRadius.circular(10)),
      child: Row(children: [
        Icon(ok ? Icons.check_circle_outline : Icons.error_outline, color: ok ? AppColors.primary : AppColors.danger, size: 20),
        const SizedBox(width: 10),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Wrap(spacing: 8, crossAxisAlignment: WrapCrossAlignment.center, children: [
              Text(_money(i['amount'] as num? ?? 0, '${i['currency'] ?? widget.cur}'), style: const TextStyle(fontWeight: FontWeight.w700)),
              StatusPill(ok ? 'active' : 'failed', label: Fmt.label('${i['status'] ?? ''}'), dot: false),
              if (i['mode'] == 'test') const StatusPill('inactive', label: 'Test', dot: false),
            ]),
            Text(
              [
                Fmt.dateTime(_dt(i['paidAt']) ?? _dt(i['createdAt'])),
                _gw(i['gateway']),
                if (i['method'] != null) '${i['method']}',
                if ('${i['number'] ?? ''}'.isNotEmpty) 'No. ${i['number']}',
              ].join(' · '),
              style: const TextStyle(color: AppColors.muted, fontSize: 12.5),
            ),
          ]),
        ),
        if (url.startsWith('http'))
          IconButton(tooltip: 'Open invoice', onPressed: () => launchUrl(Uri.parse(url), webOnlyWindowName: '_blank'), icon: const Icon(Icons.open_in_new, size: 18)),
      ]),
    );
  }

  Widget _history(Map<String, dynamic> h) {
    final from = h['previousStatus'] == null ? null : '${_statusWord(h['previousStatus'])}${'${h['previousPlanName'] ?? ''}'.isNotEmpty && h['previousStatus'] != 'expired' ? ' (${h['previousPlanName']})' : ''}';
    final to = '${_statusWord(h['status'])}${'${h['planName'] ?? ''}'.isNotEmpty && h['status'] != 'expired' ? ' (${h['planName']})' : ''}';
    final why = _reason(h['reason']);
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        const Padding(padding: EdgeInsets.only(top: 5), child: Icon(Icons.circle, size: 8, color: AppColors.primary)),
        const SizedBox(width: 10),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(from == null ? to : '$from → $to', style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13.5)),
            Text(
              [
                Fmt.dateTime(_dt(h['at'])),
                if (h['gateway'] != null) '${_gw(h['gateway'])} · ${h['interval'] == 'year' ? 'yearly' : 'monthly'}',
                if (why.isNotEmpty) why,
              ].join(' · '),
              style: const TextStyle(color: AppColors.muted, fontSize: 12.5),
            ),
          ]),
        ),
      ]),
    );
  }
}

/// One labelled value in the details, with an optional line explaining it.
class _Fact extends StatelessWidget {
  final String label;
  final String value;
  final String? hint;
  final bool mono;
  const _Fact(this.label, this.value, {this.hint, this.mono = false});

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 7),
        child: LayoutBuilder(builder: (context, c) {
          final l = Text(label, style: const TextStyle(color: AppColors.muted, fontSize: 13));
          final v = Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            SelectableText(value.isEmpty ? '—' : value,
                style: TextStyle(fontWeight: FontWeight.w600, fontSize: 13.5, fontFamily: mono ? 'monospace' : null)),
            if (hint != null) Text(hint!, style: const TextStyle(color: AppColors.muted, fontSize: 12)),
          ]);
          if (c.maxWidth < 440) return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [l, const SizedBox(height: 2), v]);
          return Row(crossAxisAlignment: CrossAxisAlignment.start, children: [SizedBox(width: 180, child: l), Expanded(child: v)]);
        }),
      );
}

// ---------------------------------------------------------------- Billing settings
class _SettingsTab extends StatefulWidget {
  final Map<String, dynamic> data;
  final VoidCallback reload;
  const _SettingsTab({required this.data, required this.reload});

  @override
  State<_SettingsTab> createState() => _SettingsTabState();
}

class _SettingsTabState extends State<_SettingsTab> {
  late final Map<String, dynamic> _cfg = _map(widget.data['config']);
  late bool _enabled = _cfg['enabled'] == true;
  late String _gateway = (_cfg['gateway'] ?? 'stripe').toString();
  late final _currency = TextEditingController(text: (_cfg['currency'] ?? 'INR').toString());
  late final _trialDays = TextEditingController(text: '${_cfg['trialDays'] ?? 14}');
  late final _company = TextEditingController(text: (_cfg['companyName'] ?? 'Booqora').toString());
  late final _appUrl = TextEditingController(text: (_cfg['appUrl'] ?? '').toString());
  late String? _trialPlan = _cfg['trialPlanId']?.toString();
  late String? _freePlan = _cfg['fallbackPlanId']?.toString();
  bool _saving = false;

  @override
  void dispose() {
    for (final c in [_currency, _trialDays, _company, _appUrl]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _save() async {
    final turningOn = _enabled && _cfg['enabled'] != true;
    if (turningOn) {
      final ok = await confirmDialog(context,
          title: 'Switch subscriptions on?',
          message: 'Every workspace that exists now gets complimentary access (no limits, no payments). '
              'New workspaces start with the trial and then need a plan. You can change any workspace later.',
          confirmLabel: 'Switch on');
      if (!ok) return;
    }
    setState(() => _saving = true);
    try {
      final r = await PlatformBilling.call('saveConfig', {
        'enabled': _enabled,
        'gateway': _gateway,
        'currency': _currency.text.trim().toUpperCase(),
        'trialDays': int.tryParse(_trialDays.text.trim()) ?? 0,
        'trialPlanId': _trialPlan ?? '',
        'fallbackPlanId': _freePlan ?? '',
        'companyName': _company.text.trim(),
        'appUrl': _appUrl.text.trim(),
      });
      if (mounted) {
        toast(context, turningOn ? 'Subscriptions are on. ${r['compedNow'] ?? 0} existing workspace(s) got complimentary access.' : 'Billing settings saved');
      }
      widget.reload();
    } catch (e) {
      if (mounted) toast(context, friendlyError(e), error: true);
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _keys(String gateway) async {
    final stripe = gateway == 'stripe';
    final a = TextEditingController();
    final b = TextEditingController();
    final hook = TextEditingController();
    final hint = _map(_map(widget.data['keys'])[gateway]);
    final url = (_map(widget.data['webhooks'])[gateway] ?? '').toString();
    final ok = await formDialog(
      context: context,
      title: '${stripe ? 'Stripe' : 'Razorpay'} account for plan fees',
      saveLabel: 'Test and save',
      width: 600,
      body: (c, setS) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
        InfoBanner(
          'Use YOUR OWN ${stripe ? 'Stripe' : 'Razorpay'} account, as the platform owner. Plan fees from workspaces are paid into it. '
          'This is separate from the accounts businesses connect for their customers\' bookings.',
          tone: Tone.brand,
        ),
        const SizedBox(height: 14),
        if (hint['connected'] == true)
          Padding(
            padding: const EdgeInsets.only(bottom: 10),
            child: Text('Connected: ${hint['hint']} (${hint['mode'] == 'live' ? 'live' : 'test'} mode). Leave a field empty to keep the saved value.',
                style: const TextStyle(color: AppColors.muted, fontSize: 12.5)),
          ),
        if (stripe)
          Field(label: 'Secret key', controller: a, hint: 'sk_live_… or sk_test_…', obscure: true, required: hint['connected'] != true)
        else ...[
          Field(label: 'Key ID', controller: a, hint: 'rzp_live_… or rzp_test_…', required: hint['connected'] != true),
          const SizedBox(height: 12),
          Field(label: 'Key Secret', controller: b, obscure: true, required: hint['connected'] != true),
        ],
        const SizedBox(height: 16),
        const MiniHeading('Webhook'),
        Text(
          stripe
              ? 'In Stripe → Developers → Webhooks, add this endpoint with the events checkout.session.completed, customer.subscription.updated, customer.subscription.deleted, invoice.paid and invoice.payment_failed. Paste its signing secret below.'
              : 'In Razorpay → Settings → Webhooks, add this URL with the subscription.* events, choose a secret, and paste the same secret below.',
          style: const TextStyle(color: AppColors.inkSoft, fontSize: 13),
        ),
        const SizedBox(height: 8),
        CopyField(label: 'Webhook URL', value: url),
        const SizedBox(height: 12),
        Field(label: stripe ? 'Webhook signing secret' : 'Webhook secret', controller: hook, hint: stripe ? 'whsec_…' : '', obscure: true),
        const SizedBox(height: 6),
        const Text('Keys are checked with the gateway, then stored on the server only. They are never shown again.', style: TextStyle(color: AppColors.muted, fontSize: 12)),
      ]),
      onSave: () => PlatformBilling.call('saveKeys', {
        'gateway': gateway,
        'keys': stripe
            ? {'secretKey': a.text.trim(), 'webhookSecret': hook.text.trim()}
            : {'keyId': a.text.trim(), 'keySecret': b.text.trim(), 'webhookSecret': hook.text.trim()},
      }),
    );
    for (final c in [a, b, hook]) {
      c.dispose();
    }
    if (ok) {
      if (mounted) toast(context, '${stripe ? 'Stripe' : 'Razorpay'} connected');
      widget.reload();
    }
  }

  Future<void> _removeKeys(String gateway) async {
    final ok = await confirmDialog(context,
        title: 'Disconnect ${gateway == 'stripe' ? 'Stripe' : 'Razorpay'}?',
        message: 'New plan payments through it stop. This is refused while workspaces still pay through it.',
        confirmLabel: 'Disconnect',
        danger: true);
    if (!ok) return;
    try {
      await PlatformBilling.call('removeKeys', {'gateway': gateway});
      if (mounted) toast(context, 'Disconnected');
      widget.reload();
    } catch (e) {
      if (mounted) toast(context, friendlyError(e), error: true);
    }
  }

  @override
  Widget build(BuildContext context) {
    final plans = _plans(widget.data).where((p) => p.active).toList();
    final free = plans.where((p) => p.free).toList();
    final keys = _map(widget.data['keys']);
    if (_trialPlan != null && !plans.any((p) => p.id == _trialPlan)) _trialPlan = null;
    if (_freePlan != null && !free.any((p) => p.id == _freePlan)) _freePlan = null;
    return PageBody(children: [
      FormSection(
        index: 0,
        title: 'Subscriptions',
        description: 'When on, new workspaces start a trial and then need a plan. Limits and read-only mode are enforced by the server.',
        children: [
          SwitchTile(
            value: _enabled,
            title: 'Subscriptions are on',
            subtitle: _cfg['enabledAt'] != null ? 'On since ${Fmt.date(DateTime.tryParse('${_cfg['enabledAt']}')?.toLocal())}' : 'Workspaces use Booqora without plans while this is off.',
            onChanged: (v) => setState(() => _enabled = v),
          ),
          FieldGrid(children: [
            Field(label: 'Name shown on checkout', controller: _company, maxLength: 80),
            Field(label: 'Currency', controller: _currency, hint: 'INR', maxLength: 3, helper: 'Razorpay subscriptions use INR'),
          ]),
          Field(label: 'App address', controller: _appUrl, hint: 'https://app.example.com', helper: 'Where workspaces return after checkout, if you host Booqora on your own domain.'),
        ],
      ),
      const SizedBox(height: 20),
      FormSection(
        index: 1,
        title: 'Trial and free plan',
        children: [
          FieldGrid(children: [
            Field(label: 'Trial days', controller: _trialDays, keyboardType: TextInputType.number, inputFormatters: [FilteringTextInputFormatter.digitsOnly], helper: '0 = no trial. One trial per owner.'),
            DropdownX<String>(label: 'Plan during the trial', value: _trialPlan, hint: 'Choose a plan', items: {for (final p in plans) p.id: p.name}, onChanged: (v) => setState(() => _trialPlan = v)),
          ]),
          DropdownX<String>(
            label: 'After a trial or cancellation',
            value: _freePlan,
            hint: 'Read-only (no free plan)',
            items: {for (final p in free) p.id: p.name},
            helper: free.isEmpty ? 'Create a plan with both prices at 0 to offer a free plan.' : 'Leave empty to make lapsed workspaces read-only instead.',
            onChanged: (v) => setState(() => _freePlan = v),
          ),
          if (_freePlan != null)
            Align(alignment: Alignment.centerLeft, child: TextButton(onPressed: () => setState(() => _freePlan = null), child: const Text('Use read-only instead'))),
        ],
      ),
      const SizedBox(height: 20),
      FormSection(
        index: 2,
        title: 'Payment gateway for plan fees',
        description: 'New subscriptions use this gateway. Existing subscriptions keep theirs.',
        children: [
          RadioCards<String>(
            value: _gateway,
            options: const [
              ('stripe', 'Stripe', 'Cards worldwide. Recurring billing with hosted checkout.'),
              ('razorpay', 'Razorpay', 'UPI autopay, cards and more in India. Charged in INR.'),
            ],
            onChanged: (v) => setState(() => _gateway = v),
          ),
          for (final g in const ['stripe', 'razorpay'])
            Container(
              margin: const EdgeInsets.only(top: 10),
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(color: AppColors.bg, borderRadius: BorderRadius.circular(10)),
              child: Row(children: [
                Expanded(
                  child: Text(
                    _map(keys[g])['connected'] == true
                        ? '${g == 'stripe' ? 'Stripe' : 'Razorpay'}: ${_map(keys[g])['hint']} · ${_map(keys[g])['mode'] == 'live' ? 'live' : 'test mode'}'
                            '${_map(keys[g])['webhookSecret'] == true ? ' · webhook set' : ' · webhook secret missing'}'
                        : '${g == 'stripe' ? 'Stripe' : 'Razorpay'}: not connected',
                    style: const TextStyle(fontWeight: FontWeight.w600),
                  ),
                ),
                if (_map(keys[g])['connected'] == true) TextButton(onPressed: () => _removeKeys(g), style: TextButton.styleFrom(foregroundColor: AppColors.danger), child: const Text('Disconnect')),
                OutlinedButton(onPressed: () => _keys(g), child: Text(_map(keys[g])['connected'] == true ? 'Update' : 'Connect')),
              ]),
            ),
        ],
      ),
      const SizedBox(height: 20),
      Align(
        alignment: Alignment.centerRight,
        child: FilledButton(
          onPressed: _saving ? null : _save,
          child: _saving ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white)) : const Text('Save billing settings'),
        ),
      ),
      const SizedBox(height: 24),
    ]);
  }
}

String _count(Object? n, String noun) {
  final v = n is num ? n.toInt() : 0;
  return '$v $noun${v == 1 ? '' : 's'}';
}

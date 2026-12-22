import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';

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
class _WorkspacesTab extends StatefulWidget {
  final Map<String, dynamic> data;
  const _WorkspacesTab({required this.data});

  @override
  State<_WorkspacesTab> createState() => _WorkspacesTabState();
}

class _WorkspacesTabState extends State<_WorkspacesTab> {
  late Future<Map<String, dynamic>> _list = PlatformBilling.call('workspaces');
  String _q = '';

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
        final q = _q.toLowerCase();
        final rows = all.where((w) => q.isEmpty || '${w['name']} ${w['ownerEmail']} ${w['slug']}'.toLowerCase().contains(q)).toList();
        return PageBody(children: [
          Row(children: [
            Expanded(child: SectionTitle('Workspaces (${all.length})', subtitle: 'Every rental business on the platform and its plan')),
            SearchField(onChanged: (v) => setState(() => _q = v), hint: 'Search name or owner'),
          ]),
          AppCard(
            padding: EdgeInsets.zero,
            child: Column(children: [
              if (rows.isEmpty) const Padding(padding: EdgeInsets.all(20), child: Text('No workspaces found', style: TextStyle(color: AppColors.muted))),
              for (var i = 0; i < rows.length; i++) _row(rows[i], i == rows.length - 1),
            ]),
          ),
        ]);
      },
    );
  }

  Widget _row(Map<String, dynamic> w, bool last) {
    final b = w['billing'] is Map ? BillingState.fromServer(Map.from(w['billing'] as Map)) : null;
    final u = _map(w['usage']);
    final paying = b != null && b.hasSubscription && const ['active', 'past_due'].contains(b.status);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 12),
      decoration: BoxDecoration(border: last ? null : const Border(bottom: BorderSide(color: AppColors.border))),
      child: Row(children: [
        Expanded(
          flex: 3,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text('${w['name']}', style: const TextStyle(fontWeight: FontWeight.w700)),
            Text('${w['ownerEmail'] ?? ''} · created ${Fmt.date(DateTime.tryParse('${w['createdAt'] ?? ''}')?.toLocal())}',
                style: const TextStyle(color: AppColors.muted, fontSize: 12)),
          ]),
        ),
        Expanded(
          flex: 3,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              StatusPill(b?.pill ?? 'inactive', label: b == null ? 'No plan' : b.statusLabel),
              const SizedBox(width: 8),
              Flexible(child: Text(b?.planName ?? '', overflow: TextOverflow.ellipsis)),
            ]),
            if (b != null)
              Text(
                [
                  if (b.trialing && b.trialEndsAt != null) 'trial until ${Fmt.date(b.trialEndsAt!)}',
                  if (paying) '${b.gateway == 'razorpay' ? 'Razorpay' : 'Stripe'} · ${b.interval == 'year' ? 'yearly' : 'monthly'}',
                  '${_count(u['members'], 'member')} · ${_count(u['products'], 'product')}',
                ].join(' · '),
                style: const TextStyle(color: AppColors.muted, fontSize: 12),
              ),
          ]),
        ),
        PopupMenuButton<String>(
          tooltip: 'Change plan access',
          onSelected: (m) => _set(w, m),
          itemBuilder: (_) => [
            PopupMenuItem(value: 'complimentary', enabled: !paying, child: const Text('Give complimentary access')),
            PopupMenuItem(value: 'trial', enabled: !paying, child: const Text('Start or extend a trial')),
            PopupMenuItem(value: 'end', enabled: !paying && b != null, child: const Text('End access (free plan or read-only)')),
          ],
        ),
      ]),
    );
  }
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

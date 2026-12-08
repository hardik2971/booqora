import 'package:flutter/material.dart';

import '../../core/format.dart';
import '../../core/theme.dart';
import '../../data/db.dart';
import '../../data/schema.dart';
import '../../data/session.dart';
import '../../widgets/anim.dart';
import '../../widgets/common.dart';
import 'settings_kit.dart';

/// Settings → Account: workspace summary and the records stored in it.
class AccountSettings extends StatefulWidget {
  const AccountSettings({super.key});

  @override
  State<AccountSettings> createState() => _AccountSettingsState();
}

class _AccountSettingsState extends State<AccountSettings> {
  late Future<List<int>> _usage = _loadUsage();

  Future<List<int>> _loadUsage() async {
    final r = await Future.wait([Db.list(C.orders), Db.list(C.products), Db.list(C.customers)]);
    return r.map((e) => e.length).toList();
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: Session.instance,
      builder: (context, _) => SettingsView(
        title: 'Account',
        subtitle: 'Your workspace and the records stored in it.',
        children: [
          _workspaceCard().enter(1),
          const SizedBox(height: 28),
          SectionTitle('Records', subtitle: 'Records stored in this workspace').enter(2),
          _usageCard().enter(3),
        ],
      ),
    );
  }

  Widget _workspaceCard() {
    final s = Session.instance;
    final ws = s.workspace;
    final created = ws?.d('createdAt');
    final slug = ws?.s('slug') ?? '';
    return AppCard(
      gradient: AppColors.heroGradient,
      padding: const EdgeInsets.all(24),
      child: Row(children: [
        Container(
          width: 52,
          height: 52,
          decoration: BoxDecoration(color: Colors.white.withValues(alpha: 0.14), borderRadius: BorderRadius.circular(14)),
          child: const Icon(Icons.storefront_outlined, color: Colors.white, size: 28),
        ),
        const SizedBox(width: 16),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
            const Text('WORKSPACE', style: TextStyle(color: Colors.white60, fontSize: 11, fontWeight: FontWeight.w700, letterSpacing: 0.8)),
            const SizedBox(height: 2),
            Text(ws?.s('name') ?? '', style: const TextStyle(color: Colors.white, fontSize: 24, fontWeight: FontWeight.w800)),
            const SizedBox(height: 4),
            Text(
              [
                if (slug.isNotEmpty) 'Store address: /s/$slug',
                if (created != null) 'Created ${Fmt.date(created)}',
                'Your role: ${s.isOwner ? 'Owner' : (s.isAdmin ? 'Admin' : 'Member')}',
              ].join(' · '),
              style: const TextStyle(color: Colors.white70),
            ),
          ]),
        ),
      ]),
    );
  }

  Widget _usageCard() {
    return FutureBuilder<List<int>>(
      future: _usage,
      builder: (context, s) {
        if (s.hasError) return Text(friendlyError(s.error!), style: const TextStyle(color: AppColors.danger));
        final d = s.data;
        final items = [
          ('Orders', Icons.receipt_long_outlined, d?[0]),
          ('Products', Icons.inventory_2_outlined, d?[1]),
          ('Customers', Icons.people_alt_outlined, d?[2]),
        ];
        return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          LayoutBuilder(builder: (context, c) {
            final cols = c.maxWidth > 480 ? 3 : 1;
            final w = (c.maxWidth - (cols - 1) * 12) / cols;
            return Wrap(spacing: 12, runSpacing: 12, children: [
              for (var i = 0; i < items.length; i++)
                SizedBox(
                  width: w,
                  child: Container(
                    padding: const EdgeInsets.all(14),
                    decoration: BoxDecoration(color: AppColors.bg, borderRadius: BorderRadius.circular(12)),
                    child: Row(children: [
                      Icon(items[i].$2, color: AppColors.primary, size: 20),
                      const SizedBox(width: 10),
                      Expanded(child: Text(items[i].$1, style: const TextStyle(color: AppColors.inkSoft))),
                      if (items[i].$3 == null)
                        const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                      else
                        CountUp(
                          value: items[i].$3!,
                          format: (v) => Fmt.integer(v),
                          style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 18),
                        ),
                    ]),
                  ).pop(i),
                ),
            ]);
          }),
          const SizedBox(height: 8),
          Align(
            alignment: Alignment.centerRight,
            child: TextButton.icon(
              onPressed: () => setState(() => _usage = _loadUsage()),
              icon: const Icon(Icons.refresh, size: 16),
              label: const Text('Refresh'),
            ),
          ),
        ]);
      },
    );
  }
}

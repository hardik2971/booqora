import 'package:flutter/material.dart';

import '../../core/format.dart';
import '../../core/theme.dart';
import '../../data/db.dart';
import '../../data/schema.dart';
import '../../data/session.dart';
import '../../widgets/anim.dart';
import '../../widgets/common.dart';
import '../../widgets/mobile.dart';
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
      builder: (context, _) => FormScaffold(
        title: 'Account',
        children: [
          const PageIntro('Your workspace and the records stored in it.'),
          _workspaceCard(),
          SGroup(
            title: 'Usage',
            description: 'Records stored in this workspace.',
            trailing: IconButton(
              visualDensity: VisualDensity.compact,
              tooltip: 'Refresh',
              icon: const Icon(Icons.refresh_rounded, size: 20),
              onPressed: () => setState(() => _usage = _loadUsage()),
            ),
            children: [_usageCard()],
          ),
        ],
      ),
    );
  }

  Widget _workspaceCard() {
    final s = Session.instance;
    final ws = s.workspace;
    final created = ws?.d('createdAt');
    final slug = ws?.s('slug') ?? '';
    return Container(
      padding: const EdgeInsets.all(20),
      decoration: BoxDecoration(
        gradient: AppColors.heroGradient,
        borderRadius: BorderRadius.circular(22),
        boxShadow: [BoxShadow(color: AppColors.primaryDeep.withValues(alpha: 0.3), blurRadius: 22, offset: const Offset(0, 10))],
      ),
      child: Row(children: [
        Container(
          width: 52,
          height: 52,
          decoration: BoxDecoration(color: Colors.white.withValues(alpha: 0.14), borderRadius: BorderRadius.circular(16)),
          child: const Icon(Icons.storefront_outlined, color: Colors.white, size: 28),
        ),
        const SizedBox(width: 14),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            const Text('WORKSPACE', style: TextStyle(color: Colors.white60, fontSize: 11, fontWeight: FontWeight.w700, letterSpacing: 0.8)),
            Text(ws?.s('name') ?? '',
                maxLines: 2, overflow: TextOverflow.ellipsis, style: const TextStyle(color: Colors.white, fontSize: 22, fontWeight: FontWeight.w800)),
            const SizedBox(height: 4),
            if (slug.isNotEmpty) Text('Store address: /s/$slug', style: const TextStyle(color: Colors.white70, fontSize: 12.5)),
            if (created != null) Text('Created ${Fmt.date(created)}', style: const TextStyle(color: Colors.white70, fontSize: 12.5)),
            Text('Your role: ${s.isOwner ? 'Owner' : (s.isAdmin ? 'Admin' : 'Member')}', style: const TextStyle(color: Colors.white70, fontSize: 12.5)),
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
          ('Orders', Icons.receipt_long_outlined, AppColors.primary, d?[0]),
          ('Products', Icons.inventory_2_outlined, AppColors.info, d?[1]),
          ('Customers', Icons.people_alt_outlined, AppColors.success, d?[2]),
        ];
        return Row(children: [
          for (var i = 0; i < items.length; i++) ...[
            if (i > 0) const SizedBox(width: 10),
            Expanded(
              child: Container(
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(color: items[i].$3.withValues(alpha: 0.08), borderRadius: BorderRadius.circular(14)),
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Icon(items[i].$2, color: items[i].$3, size: 20),
                  const SizedBox(height: 8),
                  if (items[i].$4 == null)
                    const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                  else
                    CountUp(value: items[i].$4!, format: (v) => Fmt.integer(v), style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 20)),
                  Text(items[i].$1, style: const TextStyle(color: AppColors.inkSoft, fontSize: 12)),
                ]),
              ).pop(i),
            ),
          ],
        ]);
      },
    );
  }
}

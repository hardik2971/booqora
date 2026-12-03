import 'package:flutter/material.dart';

import '../core/theme.dart';

/// Public demo accounts shown under the sign-in forms.
class DemoAccounts {
  /// Staff login for the platform and the mobile app (workspace "Booqora Demo").
  static const staffEmail = 'demo@booqora.io';
  static const staffPassword = 'Demo@12345';

  /// Store customer login, shown on the demo store's account page only.
  static const customerEmail = 'customer@booqora.io';
  static const customerPassword = 'Demo@12345';
  static const demoStores = {'booqora-demo'};
}

/// "Demo account" card: shows the credentials and fills the sign-in form on tap.
class DemoLoginCard extends StatefulWidget {
  final String email, password;
  final String title;
  final VoidCallback onFill;
  const DemoLoginCard({super.key, required this.email, required this.password, required this.onFill, this.title = 'Demo account'});

  @override
  State<DemoLoginCard> createState() => _DemoLoginCardState();
}

class _DemoLoginCardState extends State<DemoLoginCard> {
  bool _filled = false;

  void _fill() {
    widget.onFill();
    setState(() => _filled = true);
    Future.delayed(const Duration(seconds: 2), () {
      if (mounted) setState(() => _filled = false);
    });
  }

  Widget _cred(IconData icon, String value) => Row(mainAxisSize: MainAxisSize.min, children: [
        Icon(icon, size: 14, color: AppColors.muted),
        const SizedBox(width: 6),
        Flexible(
          child: SelectableText(value, maxLines: 1, style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: AppColors.ink)),
        ),
      ]);

  @override
  Widget build(BuildContext context) {
    return Material(
      color: AppColors.primarySoft.withValues(alpha: 0.6),
      borderRadius: BorderRadius.circular(14),
      child: InkWell(
        borderRadius: BorderRadius.circular(14),
        onTap: _fill,
        child: Container(
          padding: const EdgeInsets.fromLTRB(14, 12, 10, 12),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: AppColors.primary.withValues(alpha: 0.22)),
          ),
          child: Row(children: [
            Container(
              width: 38,
              height: 38,
              decoration: BoxDecoration(color: Colors.white, borderRadius: BorderRadius.circular(11)),
              child: const Icon(Icons.key_rounded, size: 19, color: AppColors.primary),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
                Text(widget.title.toUpperCase(),
                    style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w800, letterSpacing: 0.8, color: AppColors.primary)),
                const SizedBox(height: 4),
                Wrap(spacing: 14, runSpacing: 2, children: [
                  _cred(Icons.mail_outline, widget.email),
                  _cred(Icons.lock_outline, widget.password),
                ]),
              ]),
            ),
            const SizedBox(width: 8),
            Tooltip(
              message: 'Fill the sign-in form',
              child: AnimatedContainer(
                duration: const Duration(milliseconds: 200),
                height: 36,
                padding: const EdgeInsets.symmetric(horizontal: 12),
                decoration: BoxDecoration(
                  color: _filled ? AppColors.success : AppColors.primary,
                  borderRadius: BorderRadius.circular(10),
                ),
                child: Row(mainAxisSize: MainAxisSize.min, children: [
                  Icon(_filled ? Icons.check_rounded : Icons.input_rounded, size: 16, color: Colors.white),
                  const SizedBox(width: 6),
                  Text(_filled ? 'Filled' : 'Use',
                      style: const TextStyle(color: Colors.white, fontSize: 13, fontWeight: FontWeight.w700)),
                ]),
              ),
            ),
          ]),
        ),
      ),
    );
  }
}

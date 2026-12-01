import 'package:flutter_test/flutter_test.dart';

import 'package:booqora_mobile/data/db.dart';
import 'package:booqora_mobile/data/pricing.dart';

void main() {
  test('rental periods round up to whole charge units', () {
    final start = DateTime(2026, 11, 1, 9);
    expect(Pricing.periods(start, start.add(const Duration(hours: 30)), 'day'), 2);
    expect(Pricing.periods(start, start.add(const Duration(hours: 3)), 'hour'), 3);
    expect(Pricing.periods(start, start, 'day'), 1);
  });

  test('order totals apply discount and tax', () {
    final t = Pricing.totals(lines: [
      {'qty': 2, 'unitPrice': 500, 'total': 1000, 'taxRate': 18},
    ], discountPercent: 10);
    expect(t['subtotal'], 1000);
    expect(t['discountTotal'], 100);
    expect(t['taxTotal'], 162);
    expect(t['total'], 1062);
  });

  test('payment status reflects paid vs total', () {
    expect(Pricing.paymentStatus(1000, 0), 'payment_due');
    expect(Pricing.paymentStatus(1000, 400), 'partially_paid');
    expect(Pricing.paymentStatus(1000, 1000), 'paid');
    expect(Pricing.paymentStatus(1000, 1200), 'overpaid');
  });

  test('late rentals keep holding stock until returned', () {
    final now = DateTime.now();
    final product = Doc('p1', {'quantity': 4});
    final late = Doc('o1', {
      'status': 'started',
      'startsAt': now.subtract(const Duration(days: 3)),
      'stopsAt': now.subtract(const Duration(hours: 5)), // overdue
      'lines': [{'productId': 'p1', 'qty': 1}],
    });
    final returned = Doc('o2', {
      'status': 'returned',
      'startsAt': now.subtract(const Duration(days: 3)),
      'stopsAt': now.add(const Duration(days: 1)),
      'lines': [{'productId': 'p1', 'qty': 2}],
    });
    expect(Pricing.available(product, now, now.add(const Duration(hours: 1)), [late, returned], const []), 3);
  });

  test('items picked up early count as out from the pickup', () {
    final now = DateTime.now();
    final product = Doc('p1', {'quantity': 2});
    final early = Doc('o1', {
      'status': 'started', // picked up today, booked from tomorrow
      'startsAt': now.add(const Duration(days: 1)),
      'stopsAt': now.add(const Duration(days: 3)),
      'lines': [{'productId': 'p1', 'qty': 1}],
    });
    expect(Pricing.available(product, now, now.add(const Duration(hours: 1)), [early], const []), 1);
    // A reserved (not yet picked up) order still only holds its booked window.
    final reserved = Doc('o2', {...early.data, 'status': 'reserved'});
    expect(Pricing.available(product, now, now.add(const Duration(hours: 1)), [reserved], const []), 2);
  });

  test('sold items never come back into stock', () {
    final now = DateTime.now();
    final card = Doc('p2', {'quantity': 9, 'type': 'sale'}); // 10 bought, 1 already deducted at pickup
    final sold = Doc('o1', {
      'status': 'started',
      'startsAt': now.subtract(const Duration(days: 2)),
      'stopsAt': now.subtract(const Duration(days: 1)),
      'lines': [{'productId': 'p2', 'qty': 1}],
    });
    final reserved = Doc('o2', {
      'status': 'reserved',
      'startsAt': now.subtract(const Duration(days: 5)),
      'stopsAt': now.subtract(const Duration(days: 4)), // rental window over, the sale still holds
      'lines': [{'productId': 'p2', 'qty': 2}],
    });
    // Started sale lines are already out of quantity; the reserved sale keeps holding 2.
    expect(Pricing.available(card, now, now.add(const Duration(days: 30)), [sold, reserved], const []), 7);
  });
}

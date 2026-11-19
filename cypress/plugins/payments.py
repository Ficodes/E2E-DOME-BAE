"""Test-only inspection and time setup, executed through charging's Django shell."""
import datetime
import json
import os

from django.conf import settings
from django.core.management import call_command

from wstore.charging_engine.charging.billing_client import BillingClient
from wstore.charging_engine.payment_client.payment_client import PaymentClient
from wstore.ordering.inventory_client import InventoryClient
from wstore.ordering.models import Order, PaymentRecord


def payment_task(action, options, run_id):
    if not settings.BILLING_HTTP_ENABLED or settings.PAYMENT_METHOD != "stripe" or settings.BILLING_ENGINE != "local":
        raise RuntimeError("Recurring plugin tasks require the isolated Stripe test stack")
    if not os.environ.get("BAE_CB_STRIPE_TEST_API_BASE"):
        raise RuntimeError("A Stripe mock API base is required")

    if action == "prepare":
        # This isolated stack is driven by the test; wall-clock cron must not race it.
        call_command("crontab", "remove")
        return {"graceHours": settings.PAYMENT_RECOVERY_GRACE_HOURS,
                "providerRole": settings.PROVIDER_ROLE, "buyerRole": settings.CUSTOMER_ROLE}

    bill_id, product_id = options["customerBillId"], options["productId"]
    inventory = InventoryClient()
    product = inventory.get_product(product_id)
    # Inventory product names are generated from the order ID. Realizing instances
    # retain the run-scoped specification names selected during UI setup.
    instances = [inventory.get_service(ref["id"]) for ref in product.get("realizingService", [])]
    instances += [inventory.get_resource(ref["id"]) for ref in product.get("realizingResource", [])]
    if len(instances) != 2 or any(run_id not in instance.get("name", "") for instance in instances):
        raise RuntimeError("Product does not belong to this Cypress run")
    if BillingClient().get_product_id_by_cb(bill_id) != product_id:
        raise RuntimeError("Bill does not belong to the test product")

    record = PaymentRecord.get_by_customer_bill_id(bill_id)
    if record.payment_type != "stripe":
        raise RuntimeError("Expected a Stripe payment record")

    if action == "expireRecovery":
        if record.first_failed_at is None or record.retry_count < 2:
            raise RuntimeError("A real failed payment and recovery attempt must precede expiry")
        status = PaymentClient.get_payment_client_class("stripe")(None).check_payment_status(record.payment_reference)
        if status != "failed" or product.get("status") != "active":
            raise RuntimeError("Expected a confirmed failed attempt and an active product")
        grace = datetime.timedelta(hours=settings.PAYMENT_RECOVERY_GRACE_HOURS)
        if grace.total_seconds() <= 0:
            raise RuntimeError("A positive recovery grace period is required")
        expired = datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None) - grace - datetime.timedelta(seconds=60)
        PaymentRecord.objects.filter(pk=record.pk).update(first_failed_at=expired)
        record.refresh_from_db()
    elif action != "record":
        raise ValueError("Unknown payment task: " + action)

    contract = Order.get_by_product_id(product_id).get_product_contract(product_id)
    return {
        "customerBillId": record.customerBill_id,
        "paymentType": record.payment_type,
        "paymentReference": record.payment_reference,
        "retryCount": record.retry_count,
        "firstFailedAt": record.first_failed_at.isoformat() if record.first_failed_at else None,
        "contract": {"item_id": str(contract.item_id), "product_id": str(contract.product_id)},
    }

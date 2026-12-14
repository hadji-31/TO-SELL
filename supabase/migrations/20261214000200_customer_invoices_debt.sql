-- Customer account: all of the customer's invoices + total outstanding debt.
-- Uses the customer session token; returns only that customer's rows.
-- Never exposes purchase/cost prices.

create or replace function public.customer_list_invoices(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_customer_id uuid := private.customer_id_from_token(p_token);
begin
  if v_customer_id is null then
    return jsonb_build_object('ok', false, 'error', 'session_expired');
  end if;

  return jsonb_build_object(
    'ok', true,
    'debt_total', coalesce((
      select sum(i.remaining)
      from public.invoices i
      where i.customer_id = v_customer_id
        and i.remaining > 0
    ), 0),
    'total_spent', coalesce((
      select sum(i.total)
      from public.invoices i
      where i.customer_id = v_customer_id
    ), 0),
    'invoices', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', x.id,
        'invoice_number', x.invoice_number,
        'created_at', x.created_at,
        'status', x.status,
        'pay_method', x.pay_method,
        'subtotal', x.subtotal,
        'discount', x.discount,
        'points_discount', x.points_discount,
        'total', x.total,
        'paid', x.paid,
        'remaining', x.remaining,
        'points_earned', x.points_earned,
        'points_redeemed', x.points_redeemed,
        'due_date', x.due_date,
        'items', coalesce((
          select jsonb_agg(jsonb_build_object(
            'name', oi.name_snapshot,
            'quantity', oi.quantity,
            'unit_price', oi.unit_price,
            'line_total', oi.line_total
          ) order by oi.id)
          from public.invoice_items oi
          where oi.invoice_id = x.id
        ), '[]'::jsonb)
      ) order by x.created_at desc)
      from public.invoices x
      where x.customer_id = v_customer_id
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.customer_list_invoices(text) from public;
grant execute on function public.customer_list_invoices(text) to anon, authenticated;

notify pgrst, 'reload schema';

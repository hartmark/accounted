-- Keep the confirmed status check and the existing deletion in one transaction.
-- The two-argument RPC retains its contract for callers without an expected status.
CREATE FUNCTION public.delete_last_voucher_if_status(p_company_id uuid, p_entry_id uuid, p_expected_status text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_status text;
BEGIN
  SELECT status INTO v_status
  FROM public.journal_entries
  WHERE id = p_entry_id AND company_id = p_company_id
  FOR UPDATE;

  IF p_expected_status IS NOT NULL AND (v_status IS NULL OR v_status <> p_expected_status) THEN
    RAISE EXCEPTION USING ERRCODE = 'PT409', MESSAGE = 'JOURNAL_ENTRY_STATUS_CHANGED';
  END IF;

  -- The row lock stays held while the original RPC authorizes and performs the deletion.
  RETURN public.delete_last_voucher(p_company_id, p_entry_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_last_voucher_if_status(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_last_voucher_if_status(uuid, uuid, text) TO authenticated, service_role;

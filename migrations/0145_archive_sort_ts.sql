-- phase: expand
-- Only absolute, numeric stored times have an immutable index key. The legacy ov_ts parser
-- still reads everything else (including relative input, invalid/null, and unusual date formats).
-- Zone-bearing text is UTC-normalized exactly as ov_ts does; naive ISO times stay naive.
CREATE FUNCTION archive_sort_ts(t text) RETURNS timestamp LANGUAGE plpgsql IMMUTABLE STRICT
    SET DateStyle TO 'ISO, YMD' SET TimeZone TO 'UTC' AS $$
BEGIN
    IF t !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?(Z|[+-][0-9]{2}(:?[0-9]{2})?)?$' THEN RETURN NULL; END IF;
    IF t ~ '(Z|[+-][0-9]{2}(:?[0-9]{2})?)$' THEN RETURN t::timestamptz AT TIME ZONE 'UTC'; END IF;
    RETURN t::timestamp;
EXCEPTION WHEN others THEN RETURN NULL;
END $$;

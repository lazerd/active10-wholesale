import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getQBTokens, qbApi } from "../lib";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export async function POST(req: NextRequest) {
  try {
    const { customerId } = await req.json();
    if (!customerId) {
      return NextResponse.json({ error: "Missing customerId" }, { status: 400 });
    }

    const tokens = await getQBTokens();
    if (!tokens) {
      return NextResponse.json({ error: "QuickBooks not connected. Please connect first." }, { status: 401 });
    }

    const { data: customer, error: custErr } = await supabase
      .from("customers")
      .select("*")
      .eq("id", customerId)
      .single();

    if (custErr || !customer) {
      return NextResponse.json({ error: "Customer not found" }, { status: 404 });
    }

    if (customer.qb_customer_id) {
      return NextResponse.json({
        success: true,
        qb_customer_id: customer.qb_customer_id,
        message: "Customer already synced to QuickBooks",
      });
    }

    const { data: app } = await supabase
      .from("applications")
      .select("*")
      .eq("email", customer.email)
      .single();

    const phone = customer.phone || app?.phone || "";
    const address = customer.address || app?.address || "";
    const displayName = customer.name || customer.email;

    // Search QB by email first. QB often holds several addresses in one field
    // ("drcarriestone@yahoo.com, info@stonechiropractic.net"), so an exact match misses them:
    // match the address anywhere in the field. Prefer active customers.
    const esc = (s: string) => s.replace(/'/g, "\\'");
    try {
      const email = String(customer.email || "").trim().toLowerCase();
      const query = await qbApi(
        tokens.realm_id,
        tokens.access_token,
        `query?query=${encodeURIComponent(
          `SELECT * FROM Customer WHERE PrimaryEmailAddr LIKE '%${esc(email)}%'`
        )}`
      );
      const hits = (query?.QueryResponse?.Customer || []).filter((c: any) =>
        String(c.PrimaryEmailAddr?.Address || "").toLowerCase().split(/[,;\s]+/).includes(email)
      );
      if (hits.length > 0) {
        const qbCust = hits.find((c: any) => c.Active !== false) || hits[0];
        await supabase.from("customers").update({ qb_customer_id: qbCust.Id }).eq("id", customerId);
        return NextResponse.json({
          success: true,
          qb_customer_id: qbCust.Id,
          message: "Matched existing QuickBooks customer by email",
        });
      }
    } catch {
      // Query failed, continue
    }

    // Search QB by name: the portal login name ("stonechiro"), then the business name
    // ("Stone Chiropractic PC" → also tried without PC/LLC/Inc), against DisplayName and CompanyName.
    const biz = String(customer.business || "").trim();
    const bizBare = biz.replace(/[,.]?\s+(pc|p\.c\.|llc|inc\.?|dc|pllc|corp\.?|ltd\.?)$/i, "").trim();
    const names = Array.from(new Set([displayName, biz, bizBare].filter(Boolean)));
    for (const n of names) {
      for (const field of ["DisplayName", "CompanyName"]) {
        try {
          const nameQuery = await qbApi(
            tokens.realm_id,
            tokens.access_token,
            `query?query=${encodeURIComponent(`SELECT * FROM Customer WHERE ${field} = '${esc(n)}'`)}`
          );
          const hits = nameQuery?.QueryResponse?.Customer || [];
          if (hits.length > 0) {
            const qbCust = hits.find((c: any) => c.Active !== false) || hits[0];
            await supabase.from("customers").update({ qb_customer_id: qbCust.Id }).eq("id", customerId);
            return NextResponse.json({
              success: true,
              qb_customer_id: qbCust.Id,
              message: `Matched existing QuickBooks customer by ${field === "DisplayName" ? "name" : "company"}`,
            });
          }
        } catch {
          // Query failed, try the next name
        }
      }
    }

    // New customer: use the business name if we have one, not the portal login.
    const newName = biz || displayName;

    // Try to create — if duplicate name error, append email to make unique
    const qbCustomerData: Record<string, unknown> = {
      DisplayName: newName,
      PrimaryEmailAddr: { Address: customer.email },
      CompanyName: customer.business || "",
    };
    if (phone) qbCustomerData.PrimaryPhone = { FreeFormNumber: phone };
    if (address) qbCustomerData.BillAddr = { Line1: address, City: customer.city || "" };

    let result;
    try {
      result = await qbApi(tokens.realm_id, tokens.access_token, "customer", "POST", qbCustomerData);
    } catch (createErr: any) {
      // If duplicate name error, retry with email appended
      if (createErr.message && createErr.message.includes("6240")) {
        qbCustomerData.DisplayName = `${newName} (${customer.email})`;
        result = await qbApi(tokens.realm_id, tokens.access_token, "customer", "POST", qbCustomerData);
      } else {
        throw createErr;
      }
    }

    const qbCustomerId = result.Customer.Id;
    await supabase.from("customers").update({ qb_customer_id: qbCustomerId }).eq("id", customerId);

    return NextResponse.json({
      success: true,
      qb_customer_id: qbCustomerId,
      message: "Customer created in QuickBooks",
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unknown error";
    console.error("QB sync-customer error:", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

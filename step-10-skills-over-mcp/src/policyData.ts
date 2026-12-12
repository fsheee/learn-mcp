export interface PolicyRule {
  line: number;
  text: string;
}

export interface PolicyDocument {
  key: "companyA" | "companyB";
  title: string;
  path: string;
  rules: PolicyRule[];
}

export const salesPolicyDocuments: PolicyDocument[] = [
  {
    key: "companyA",
    title: "Sales policy",
    path: "stockroom://step-08/company-a/sales-policy",
    rules: [
      { line: 1, text: "Maximum 10% discount for orders under $500." },
      { line: 2, text: "Maximum 15% discount for premium customers." },
      { line: 3, text: "No discount on clearance items." },
      { line: 4, text: "Orders over $2000 require manager approval." },
      { line: 5, text: "Seasonal promotions may extend discount limits." },
    ],
  },
  {
    key: "companyB",
    title: "Sales policy",
    path: "stockroom://step-08/company-b/sales-policy",
    rules: [
      { line: 1, text: "Maximum 5% discount for all customers." },
      { line: 2, text: "No discount on seasonal items." },
      { line: 3, text: "Minimum order $100 to qualify for any discount." },
      { line: 4, text: "Maximum 8% discount for annual customers." },
      { line: 5, text: "All discounts must be pre-approved in writing." },
    ],
  },
];

/**
 * Resource URIs that carry no tenant identifier.
 *
 * A resource is a named read, and the company it reads comes from the verified
 * token, never from the URI. Keeping the URIs in one module lets the tenancy
 * tests prove that no company ID can be guessed into a resource name.
 */

export const COMPANY_SETTINGS_RESOURCE_URI = "company://settings";
export const SCHEMA_RESOURCE_URI = "schema://tables";

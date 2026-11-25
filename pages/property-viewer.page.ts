
import { Page, Locator, expect } from '@playwright/test';
import type { Request, Response, Route } from '@playwright/test';

import type {
  WetlandDetails,
  WetlandIdentifyFeature,
  ParcelDetails,
  ParcelPolygonGeometry,
  ParcelWetlandFeature
} from '../models/WetlandDetails.model';

import * as fs from 'fs';
import * as path from 'path';

export interface MapClick {
  x: number;
  y: number;
  diagnostic?: {
    originalGeographicPoint: {
      x: number;
      y: number;
    };
  };
}

interface IdentifyApiResponse {
  results?: WetlandIdentifyFeature[];
  error?: {
    code?: number;
    message?: string;
  };
}

interface IdentifyAttemptDiagnostic {
  attempt: number;
  startedAt: string;
  durationMs: number;
  requestUrl: string | null;
  requestMethod: string | null;
  status: number | null;
  responseReceived: boolean;
  responseFeatureCount: number;
  wetlandFeatureCount: number;
  error: string | null;
}

interface IdentifyRequestResponse {
  request: Request;
  response: Response;
}

interface WetlandPopupExtraction {
  objectId: number | string;
  nwiId: string | null;
  attributes: NonNullable<ParcelWetlandFeature['attributes']>;
  general: WetlandDetails;
}

// Convert either JSON or JSONP response into a JSON object.
function parseIdentifyResponse(
  responseText: string
): IdentifyApiResponse {
  const trimmedResponse = responseText.trim();

  if (!trimmedResponse) {
    throw new Error('GIS Identify response body is empty.');
  }

  let jsonText = trimmedResponse;

  if (!trimmedResponse.startsWith('{')) {
    // JSONP response: callbackFunction({...});
    const openingBracket = trimmedResponse.indexOf('(');
    const closingBracket = trimmedResponse.lastIndexOf(')');

    if (
      openingBracket === -1 ||
      closingBracket === -1 ||
      closingBracket <= openingBracket
    ) {
      throw new Error('Unable to identify JSONP response boundaries.');
    }

    jsonText = trimmedResponse.substring(
      openingBracket + 1,
      closingBracket
    );
  }

  return JSON.parse(jsonText) as IdentifyApiResponse;
}

function distanceToPolygon(
  point: { x: number; y: number },
  rings: number[][][]
): number {
  let inside = false;
  let minimumDistance = Number.POSITIVE_INFINITY;

  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [x1, y1] = ring[j];
      const [x2, y2] = ring[i];

      if ((y1 > point.y) !== (y2 > point.y)) {
        const crossingX =
          x1 + ((point.y - y1) * (x2 - x1)) / (y2 - y1);

        if (point.x < crossingX) {
          inside = !inside;
        }
      }

      const segmentX = x2 - x1;
      const segmentY = y2 - y1;
      const segmentLengthSquared =
        segmentX * segmentX + segmentY * segmentY;
      const projection = segmentLengthSquared === 0
        ? 0
        : Math.max(
          0,
          Math.min(
            1,
            ((point.x - x1) * segmentX +
              (point.y - y1) * segmentY) /
            segmentLengthSquared
          )
        );
      const closestX = x1 + projection * segmentX;
      const closestY = y1 + projection * segmentY;

      minimumDistance = Math.min(
        minimumDistance,
        Math.hypot(point.x - closestX, point.y - closestY)
      );
    }
  }

  return inside ? 0 : minimumDistance;
}

export class PropertyViewerPage {
  private readonly page: Page;
  private readonly map: Locator;
  private readonly addressSearch: Locator;
  private readonly generalInfo: Locator;

  private readonly identifyEndpoint =
    '/FWSWetlandsMapper/Wetlands/MapServer/identify';

  private readonly identifyTimeoutMs = 30000;
  private readonly maxIdentifyAttempts = 3;
  private readonly popupTimeoutMs = 15000;

  // Search within a 5-pixel radius around the clicked map location.
  private readonly identifyTolerancePixels = 5;

  constructor(page: Page) {
    this.page = page;
    this.map = page.locator('#mapDiv');
    this.addressSearch = page.locator('#geosearch_input');
    this.generalInfo = page.locator('#generalInfo');
  }

  // Check whether Layer 1 contains a wetland feature
  // at the exact geocoded address coordinates.
  private async inspectWetlandLayerAtPoint(
    point: { x: number; y: number }
  ): Promise<void> {
    const baseUrl =
      'https://gis1.wim.usgs.gov/server/rest/services/' +
      'FWSWetlandsMapper/Wetlands/MapServer';

    // First retrieve Layer 1 metadata.
    const metadataResponse = await this.page.request.get(
      `${baseUrl}/1?f=pjson`
    );

    if (!metadataResponse.ok()) {
      throw new Error(
        `Unable to retrieve Layer 1 metadata: HTTP ${metadataResponse.status()}`
      );
    }


    const metadata = await metadataResponse.json();

    console.log('\n========== WETLAND LAYER 1 METADATA ==========');
    console.log(JSON.stringify({
      id: metadata.id,
      name: metadata.name,
      type: metadata.type,
      geometryType: metadata.geometryType,
      defaultVisibility: metadata.defaultVisibility,
      minScale: metadata.minScale,
      maxScale: metadata.maxScale,
      fields: metadata.fields?.map((field: any) => ({
        name: field.name,
        type: field.type
      }))
    }, null, 2));


    // Query Layer 1 directly at the geocoded address.
    const params = new URLSearchParams({
      f: 'json',
      where: '1=1',
      geometry: JSON.stringify({
        x: point.x,
        y: point.y,
        spatialReference: { wkid: 3857 }
      }),
      geometryType: 'esriGeometryPoint',
      inSR: '3857',
      spatialRel: 'esriSpatialRelIntersects',
      outFields: '*',
      returnGeometry: 'true',
      outSR: '3857'
    });

    const queryResponse = await this.page.request.get(
      `${baseUrl}/1/query?${params.toString()}`,
      {
        timeout: 60000
      }
    );

    if (!queryResponse.ok()) {
      throw new Error(
        `Layer 1 query failed: HTTP ${queryResponse.status()}`
      );
    }

    const queryData = await queryResponse.json();

    console.log('\n========== DIRECT WETLAND LAYER QUERY ==========');
    console.log(JSON.stringify({
      queryPoint: point,
      featureCount: queryData.features?.length ?? 0,
      features: queryData.features ?? [],
      error: queryData.error ?? null
    }, null, 2));

    console.log('===============================================\n');
  }

  private async inspectNearbyWetlandFeatures(
    point: { x: number; y: number }
  ): Promise<void> {
    const layerQueryUrl =
      'https://gis1.wim.usgs.gov/server/rest/services/' +
      'FWSWetlandsMapper/Wetlands/MapServer/1/query';

    // Approximate search radii in ground metres.
    const searchDistances = [25, 50, 100, 250, 500];

    // Convert Web Mercator Y coordinate to latitude.
    const earthRadius = 6378137;
    const latitude =
      2 * Math.atan(Math.exp(point.y / earthRadius)) -
      Math.PI / 2;

    // Adjust the radius for Web Mercator scale distortion.
    const latitudeRadians = latitude;
    const scaleAdjustment = Math.cos(latitudeRadians);

    console.log('\n========== NEARBY WETLAND SEARCH ==========');
    console.log('Search point:', point);

    for (const distance of searchDistances) {
      try {
        const projectedRadius = distance * scaleAdjustment;
        const rings: number[][] = [];

        // Create a 32-sided polygon around the address point.
        for (let i = 0; i <= 32; i++) {
          const angle = (2 * Math.PI * i) / 32;

          rings.push([
            point.x + projectedRadius * Math.cos(angle),
            point.y + projectedRadius * Math.sin(angle)
          ]);
        }

        const geometry = {
          rings: [rings],
          spatialReference: { wkid: 3857 }
        };

        const response = await this.page.request.get(
          layerQueryUrl,
          {
            params: {
              f: 'json',
              where: '1=1',
              geometry: JSON.stringify(geometry),
              geometryType: 'esriGeometryPolygon',
              inSR: '3857',
              spatialRel: 'esriSpatialRelIntersects',
              outFields: '*',
              returnGeometry: 'false'
            },
            timeout: 60000
          }
        );

        if (!response.ok()) {
          console.warn(
            `Nearby query failed at ${distance}m. ` +
            `HTTP status: ${response.status()}`
          );
          continue;
        }

        const result = await response.json();

        if (result.error) {
          console.warn(
            `GIS query error at ${distance}m:`,
            JSON.stringify(result.error)
          );
          continue;
        }

        const features = result.features ?? [];

        console.log(`\nSearch radius: ${distance} metres`);
        console.log(`Feature count: ${features.length}`);
        console.log(
          'Features:',
          JSON.stringify(features, null, 2)
        );

      } catch (error) {
        console.warn(
          `Nearby search failed at ${distance}m:`,
          error
        );
      }
    }

    console.log('\n========== END NEARBY WETLAND SEARCH ==========\n');
  }


  private async inspectDistanceToNearbyWetlands(
    point: { x: number; y: number }
  ): Promise<void> {
    const layerQueryUrl =
      'https://gis1.wim.usgs.gov/server/rest/services/' +
      'FWSWetlandsMapper/Wetlands/MapServer/1/query';

    // These are the two OBJECTIDs found by the nearby search.
    const objectIds = '3810482,3329826';

    const response = await this.page.request.get(
      layerQueryUrl,
      {
        params: {
          f: 'json',
          objectIds,
          outFields: '*',
          returnGeometry: 'true',
          outSR: '3857'
        },
        timeout: 60000
      }
    );

    if (!response.ok()) {
      throw new Error(
        `Unable to retrieve wetland geometries. HTTP ${response.status()}`
      );
    }

    const result = await response.json();

    if (result.error) {
      throw new Error(
        `Wetland geometry query failed: ${JSON.stringify(result.error)}`
      );
    }

    const earthRadius = 6378137;
    const latitude =
      2 * Math.atan(Math.exp(point.y / earthRadius)) -
      Math.PI / 2;

    const groundScale = Math.cos(latitude);

    const pointInRing = (
      px: number,
      py: number,
      ring: number[][]
    ): boolean => {
      let inside = false;

      for (
        let i = 0, j = ring.length - 1;
        i < ring.length;
        j = i++
      ) {
        const xi = ring[i][0];
        const yi = ring[i][1];
        const xj = ring[j][0];
        const yj = ring[j][1];

        const intersects =
          (yi > py) !== (yj > py) &&
          px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;

        if (intersects) {
          inside = !inside;
        }
      }

      return inside;
    };

    const distanceToSegment = (
      px: number,
      py: number,
      ax: number,
      ay: number,
      bx: number,
      by: number
    ): number => {
      const dx = bx - ax;
      const dy = by - ay;

      const lengthSquared = dx * dx + dy * dy;

      if (lengthSquared === 0) {
        return Math.hypot(px - ax, py - ay);
      }

      const t = Math.max(
        0,
        Math.min(
          1,
          ((px - ax) * dx + (py - ay) * dy) / lengthSquared
        )
      );

      const closestX = ax + t * dx;
      const closestY = ay + t * dy;

      return Math.hypot(px - closestX, py - closestY);
    };

    console.log('\n========== WETLAND DISTANCE ANALYSIS ==========');

    for (const feature of result.features ?? []) {
      const attributes = feature.attributes ?? {};

      const getAttribute = (fieldName: string): unknown => {
        return (
          attributes[fieldName] ??
          attributes[`Wetlands_CONUS_East.${fieldName}`] ??
          attributes[`Wetlands.${fieldName}`] ??
          null
        );
      };
      const rings: number[][][] = feature.geometry?.rings ?? [];

      if (rings.length === 0) {
        console.warn(
          `No polygon geometry returned for OBJECTID ${attributes.OBJECTID}`
        );
        continue;
      }

      // Even-odd rule handles polygon interiors and holes.
      const insideRingCount = rings.filter(
        ring => pointInRing(point.x, point.y, ring)
      ).length;

      const isInsidePolygon = insideRingCount % 2 === 1;

      let minimumProjectedDistance = Infinity;

      for (const ring of rings) {
        for (let i = 0; i < ring.length - 1; i++) {
          const distance = distanceToSegment(
            point.x,
            point.y,
            ring[i][0],
            ring[i][1],
            ring[i + 1][0],
            ring[i + 1][1]
          );

          minimumProjectedDistance = Math.min(
            minimumProjectedDistance,
            distance
          );
        }
      }

      const groundDistanceMeters = isInsidePolygon
        ? 0
        : minimumProjectedDistance * groundScale;

      console.log({
        objectId: getAttribute('OBJECTID'),
        wetlandType: getAttribute('WETLAND_TYPE'),
        nwiCode: getAttribute('ATTRIBUTE'),
        acres: getAttribute('ACRES'),
        isAddressPointInsideWetland: isInsidePolygon,
        approximateDistanceMeters: Number(
          groundDistanceMeters.toFixed(2)
        )
      });
    }

    console.log('========== END DISTANCE ANALYSIS ==========\n');
  }


  // STEP 0: Find the actual property parcel using its address.
  //
  // This method queries the official York County parcel service.
  // It does not use nearby wetlands or the geocoded address point
  // as a substitute for the property boundary.
  async findParcelByAddress(address: string): Promise<ParcelDetails> {
    const serviceUrl =
      'https://arcweb1.ycpc.org/server/rest/services/' +
      'OPEN_DATA/Parcels/FeatureServer/0';

    const queryUrl = `${serviceUrl}/query`;

    // Retrieve parcel-layer metadata to verify the required fields.
    const metadataResponse = await this.page.request.get(
      `${serviceUrl}?f=pjson`,
      { timeout: 60000 }
    );

    if (!metadataResponse.ok()) {
      throw new Error(
        `Unable to retrieve York County parcel metadata. ` +
        `HTTP ${metadataResponse.status()}`
      );
    }

    const metadata = await metadataResponse.json();

    if (metadata.error) {
      throw new Error(
        `Parcel metadata error: ${JSON.stringify(metadata.error)}`
      );
    }

    const availableFields = new Map<string, string>(
      (metadata.fields ?? []).map((field: {
        name: string;
        type: string;
      }) => [field.name.toUpperCase(), field.type])
    );

    const requiredFields = [
      'PIDN',
      'PROPADR',
      'SITE_ST_NO',
      'SITE_ST_NAME'
    ];

    const missingFields = requiredFields.filter(
      field => !availableFields.has(field)
    );

    if (missingFields.length > 0) {
      throw new Error(
        `The York County parcel service is missing required fields: ` +
        missingFields.join(', ')
      );
    }

    // The map search accepts a full address, while the parcel service
    // searches by the house number and street line.
    const streetAddress = address.split(',')[0].trim();
    const addressMatch = streetAddress.match(
      /^(\d+)\s+(.+)$/
    );

    if (!addressMatch) {
      throw new Error(
        `Unable to parse the house number and street name from: ${address}`
      );
    }

    const houseNumber = addressMatch[1];
    const remainingAddress = addressMatch[2];

    // Remove common street suffixes so that the street name can
    // be compared with the county's SITE_ST_NAME field.
    const streetName = remainingAddress
      .replace(
        /\b(ROAD|RD|STREET|ST|AVENUE|AVE|DRIVE|DR|LANE|LN|COURT|CT|BOULEVARD|BLVD|HIGHWAY|HWY)\b\.?/gi,
        ''
      )
      .trim();

    if (!streetName) {
      throw new Error(
        `Unable to determine the street name from: ${address}`
      );
    }

    const escapeSql = (value: string): string =>
      value.replace(/'/g, "''");

    const houseNumberFieldType =
      availableFields.get('SITE_ST_NO') ?? '';

    const numericHouseNumber =
      /^esriFieldType(Integer|SmallInteger|OID|Double|Single)$/i.test(
        houseNumberFieldType
      );

    const houseNumberExpression = numericHouseNumber
      ? `SITE_ST_NO = ${houseNumber}`
      : `SITE_ST_NO = '${escapeSql(houseNumber)}'`;

    const escapedStreetName = escapeSql(streetName.toUpperCase());

    // Search by house number and street name.
    // The property-address condition is included as a fallback
    // for differences in the county's street-name formatting.
    const where = [
      `(${houseNumberExpression} AND ` +
      `UPPER(SITE_ST_NAME) LIKE '%${escapedStreetName}%')`,
      `(UPPER(PROPADR) LIKE '%${escapeSql(houseNumber)}%' AND ` +
      `UPPER(PROPADR) LIKE '%${escapedStreetName}%')`
    ].join(' OR ');

    console.log('\n========== YORK COUNTY PARCEL LOOKUP ==========');
    console.log('Input address:', address);
    console.log('Parcel query:', where);

    const queryResponse = await this.page.request.post(
      queryUrl,
      {
        form: {
          f: 'json',
          where,
          outFields:
            'PIDN,PROPADR,SITE_ST_NO,SITE_ST_DIR,' +
            'SITE_ST_NAME,SITE_ST_SUF,DISTRICT',
          returnGeometry: 'true',
          outSR: '3857'
        },
        timeout: 60000
      }
    );

    if (!queryResponse.ok()) {
      throw new Error(
        `York County parcel query failed. ` +
        `HTTP ${queryResponse.status()}`
      );
    }

    const queryData = await queryResponse.json();

    if (queryData.error) {
      throw new Error(
        `York County parcel query error: ` +
        `${JSON.stringify(queryData.error)}`
      );
    }

    if (queryData.exceededTransferLimit) {
      throw new Error(
        'The parcel query exceeded the service transfer limit. ' +
        'The address query must be narrowed before selecting a parcel.'
      );
    }

    const features = queryData.features ?? [];

    console.log('Parcel candidates returned:', features.length);

    if (features.length === 0) {
      throw new Error(
        `No York County parcel was found for address: ${address}. ` +
        'Check the address spelling and the county parcel data.'
      );
    }

    // Normalize the input and returned address for comparison.
    const normalizeAddress = (value: string): string =>
      value
        .toUpperCase()
        .replace(/[.,]/g, ' ')
        .replace(/\bROAD\b/g, 'RD')
        .replace(/\bSTREET\b/g, 'ST')
        .replace(/\bAVENUE\b/g, 'AVE')
        .replace(/\bDRIVE\b/g, 'DR')
        .replace(/\bLANE\b/g, 'LN')
        .replace(/\s+/g, ' ')
        .trim();

    const normalizedInput = normalizeAddress(streetAddress);

    // Prefer candidates whose returned property address matches
    // the requested address. Do not silently select a nearby parcel.
    const matchingFeatures = features.filter(
      (feature: {
        attributes?: Record<string, unknown>;
      }) => {
        const attributes = feature.attributes ?? {};
        const propertyAddress = String(
          attributes.PROPADR ?? ''
        );

        return (
          normalizeAddress(propertyAddress) === normalizedInput
        );
      }
    );

    const candidates =
      matchingFeatures.length > 0
        ? matchingFeatures
        : features;

    if (candidates.length !== 1) {
      console.error(
        'Ambiguous parcel candidates:',
        JSON.stringify(
          candidates.map((feature: {
            attributes?: Record<string, unknown>;
          }) => ({
            parcelId: feature.attributes?.PIDN,
            propertyAddress: feature.attributes?.PROPADR,
            district: feature.attributes?.DISTRICT
          })),
          null,
          2
        )
      );

      throw new Error(
        `The address "${address}" returned ${candidates.length} ` +
        'possible parcels. The framework will not choose one automatically. ' +
        'Review the candidate parcel IDs and addresses in the test output.'
      );
    }

    const selectedFeature = candidates[0];
    const attributes = selectedFeature.attributes ?? {};
    const geometry = selectedFeature.geometry as
      | ParcelPolygonGeometry
      | undefined;

    const parcelId = String(attributes.PIDN ?? '').trim();
    const propertyAddress = String(
      attributes.PROPADR ?? ''
    ).trim();

    if (!parcelId) {
      throw new Error(
        'The matched parcel does not contain a PIDN value.'
      );
    }

    if (!geometry?.rings || geometry.rings.length === 0) {
      throw new Error(
        `Parcel ${parcelId} was returned without polygon geometry.`
      );
    }

    const vertexCount = geometry.rings.reduce(
      (total, ring) => total + ring.length,
      0
    );

    const parcel: ParcelDetails = {
      parcelId,
      propertyAddress,
      district: attributes.DISTRICT
        ? String(attributes.DISTRICT)
        : null,
      geometry
    };

    console.log('\n========== MATCHED PROPERTY PARCEL ==========');
    console.log(
      JSON.stringify(
        {
          parcelId: parcel.parcelId,
          propertyAddress: parcel.propertyAddress,
          district: parcel.district,
          geometrySpatialReference: parcel.geometry.spatialReference,
          ringCount: parcel.geometry.rings.length,
          vertexCount
        },
        null,
        2
      )
    );
    console.log('==============================================\n');

    return parcel;
  }


  // STEP 0.2: Find NWI wetlands intersecting the actual property parcel.
  //
  // Only Layer 1 (Wetlands_CONUS_East) is queried.
  // The parcel polygon, not the geocoded address point, defines
  // the spatial search area.
  async getParcelWetlandIntersections(
    parcel: ParcelDetails
  ): Promise<ParcelWetlandFeature[]> {
    const layerUrl =
      'https://gis1.wim.usgs.gov/server/rest/services/' +
      'FWSWetlandsMapper/Wetlands/MapServer/1';

    const queryUrl = `${layerUrl}/query`;

    if (
      !parcel.geometry?.rings ||
      parcel.geometry.rings.length === 0
    ) {
      throw new Error(
        `Parcel ${parcel.parcelId} has no polygon rings.`
      );
    }

    // York County parcel geometry is requested using outSR=3857.
    // If the response omits spatialReference, use the requested WKID.
    const parcelWkid =
      parcel.geometry.spatialReference?.latestWkid ??
      parcel.geometry.spatialReference?.wkid ??
      3857;

    console.log('\n========== PARCEL SPATIAL REFERENCE ==========');
    console.log('Parcel ID:', parcel.parcelId);
    console.log('Spatial Reference:', parcelWkid);
    console.log('==============================================');

    console.log(
      '\n========== PARCEL-TO-WETLAND INTERSECTION =========='
    );

    console.log('Parcel ID:', parcel.parcelId);
    console.log('Property address:', parcel.propertyAddress);
    console.log('Parcel spatial reference:', parcelWkid);
    console.log('Parcel ring count:', parcel.geometry.rings.length);

    const response = await this.page.request.post(
      queryUrl,
      {
        form: {
          f: 'json',
          where: '1=1',
          geometry: JSON.stringify(parcel.geometry),
          geometryType: 'esriGeometryPolygon',
          inSR: String(parcelWkid),
          spatialRel: 'esriSpatialRelIntersects',
          outFields: '*',
          returnGeometry: 'true',
          outSR: '3857'
        },
        timeout: 120000
      }
    );

    if (!response.ok()) {
      throw new Error(
        `NWI parcel intersection query failed. ` +
        `HTTP ${response.status()}`
      );
    }

    const result = await response.json();

    if (result.error) {
      throw new Error(
        `NWI parcel intersection query returned a GIS error: ` +
        `${JSON.stringify(result.error)}`
      );
    }

    if (result.exceededTransferLimit) {
      throw new Error(
        `The NWI query exceeded its transfer limit for parcel ` +
        `${parcel.parcelId}. We need to retrieve the matching OBJECTIDs ` +
        `in batches before extracting the geometries.`
      );
    }

    const features = (
      result.features ?? []
    ) as ParcelWetlandFeature[];

    // Validate every returned feature before accepting it.
    for (const feature of features) {
      const attributes = feature.attributes ?? {};

      const objectId =
        attributes.OBJECTID ??
        attributes['Wetlands_CONUS_East.OBJECTID'];

      if (objectId === undefined || objectId === null) {
        throw new Error(
          'An intersecting NWI feature was returned without OBJECTID. ' +
          `Attributes: ${JSON.stringify(attributes)}`
        );
      }

      if (
        !feature.geometry?.rings ||
        feature.geometry.rings.length === 0
      ) {
        throw new Error(
          `NWI feature ${objectId} was returned without polygon geometry.`
        );
      }
    }

    const getAttribute = (
      attributes: Record<string, unknown>,
      fieldName: string
    ): unknown => {
      return (
        attributes[fieldName] ??
        attributes[`Wetlands_CONUS_East.${fieldName}`] ??
        attributes[`Wetlands.${fieldName}`] ??
        null
      );
    };

    const summary = features.map(feature => {
      const attributes = feature.attributes;

      return {
        objectId: getAttribute(attributes, 'OBJECTID'),
        wetlandType: getAttribute(attributes, 'WETLAND_TYPE'),
        nwiCode: getAttribute(attributes, 'ATTRIBUTE'),
        acres: getAttribute(attributes, 'ACRES'),
        nwiId: getAttribute(attributes, 'NWI_ID'),
        ringCount: feature.geometry?.rings.length ?? 0
      };
    });

    console.log('\nIntersecting wetland count:', features.length);

    console.log(
      'Intersecting wetland summary:',
      JSON.stringify(summary, null, 2)
    );

    console.log(
      '\n========== END PARCEL INTERSECTION ==========\n'
    );

    return features;
  }

  async findNearestPubhxWetland(
    point: { x: number; y: number }
  ): Promise<ParcelWetlandFeature> {
    const queryUrl =
      'https://gis1.wim.usgs.gov/server/rest/services/' +
      'FWSWetlandsMapper/Wetlands/MapServer/1/query';
    const searchDistancesMeters = [
      25, 50, 100, 250, 500, 1000, 2500, 5000
    ];
    const latitude =
      2 * Math.atan(Math.exp(point.y / 6378137)) -
      Math.PI / 2;
    const projectedMetersPerGroundMeter = 1 / Math.cos(latitude);

    for (const distanceMeters of searchDistancesMeters) {
      const radius = distanceMeters * projectedMetersPerGroundMeter;
      const ring: number[][] = [];

      for (let i = 0; i <= 32; i++) {
        const angle = (2 * Math.PI * i) / 32;
        ring.push([
          point.x + radius * Math.cos(angle),
          point.y + radius * Math.sin(angle)
        ]);
      }

      const response = await this.page.request.get(queryUrl, {
        params: {
          f: 'json',
          where: "Wetlands_CONUS_East.ATTRIBUTE = 'PUBHx'",
          geometry: JSON.stringify({
            rings: [ring],
            spatialReference: { wkid: 3857 }
          }),
          geometryType: 'esriGeometryPolygon',
          inSR: '3857',
          spatialRel: 'esriSpatialRelIntersects',
          outFields: '*',
          returnGeometry: 'true',
        },
        timeout: 60000
      });

      if (!response.ok()) {
        throw new Error(
          `Nearest PUBHx query failed at ${distanceMeters} metres. ` +
          `HTTP ${response.status()}`
        );
      }

      const result = await response.json();

      if (result.error) {
        throw new Error(
          `Nearest PUBHx query returned a GIS error: ` +
          `${JSON.stringify(result.error)}`
        );
      }

      if (result.exceededTransferLimit) {
        throw new Error(
          `Nearest PUBHx query exceeded the transfer limit within ` +
          `${distanceMeters} metres.`
        );
      }

      const features = (
        result.features ?? []
      ) as ParcelWetlandFeature[];

      const candidates = features.filter(feature =>
        String(
          feature.attributes?.ATTRIBUTE ??
          feature.attributes?.['Wetlands_CONUS_East.ATTRIBUTE'] ??
          ''
        ).toUpperCase() === 'PUBHX'
      );

      if (candidates.length === 0) {
        continue;
      }

      const candidatesWithDistance = candidates.map(feature => {
        const rings = feature.geometry?.rings;

        if (!rings?.length) {
          throw new Error(
            `Nearest PUBHx candidate ${String(feature.attributes?.OBJECTID ?? 'unknown')} ` +
            'was returned without polygon geometry.'
          );
        }

        return {
          feature,
          distance: distanceToPolygon(point, rings)
        };
      });

      const nearest = candidatesWithDistance.reduce(
        (closest, candidate) =>
          candidate.distance < closest.distance
            ? candidate
            : closest
      );
      const attributes = nearest.feature.attributes ?? {};

      console.log(
        `Nearest PUBHx feature found within ${distanceMeters} metres:`,
        JSON.stringify({
          objectId:
            attributes.OBJECTID ??
            attributes['Wetlands_CONUS_East.OBJECTID'],
          nwiId:
            attributes.NWI_ID ??
            attributes['Wetlands_CONUS_East.NWI_ID'],
          distanceMeters: Number(
            (nearest.distance * Math.cos(latitude)).toFixed(2)
          )
        })
      );

      return nearest.feature;
    }

    throw new Error(
      `No PUBHx wetland was found within ` +
      `${searchDistancesMeters[searchDistancesMeters.length - 1]} metres ` +
      'of the geocoded address.'
    );
  }

  // Method A — Find a point inside the wetland polygon
  private findWetlandInteriorPoint(
    rings: number[][][]
  ): { x: number; y: number } {
    if (!rings || rings.length === 0) {
      throw new Error('Wetland polygon has no rings.');
    }

    const coordinates = rings.flat();

    const xs = coordinates.map(point => point[0]);
    const ys = coordinates.map(point => point[1]);

    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);

    if (
      !Number.isFinite(minX) ||
      !Number.isFinite(maxX) ||
      !Number.isFinite(minY) ||
      !Number.isFinite(maxY) ||
      minX === maxX ||
      minY === maxY
    ) {
      throw new Error('Wetland polygon has invalid or zero-area bounds.');
    }

    // Even-odd point-in-polygon test.
    // This also accounts for interior rings representing holes.
    const isInsidePolygon = (
      px: number,
      py: number
    ): boolean => {
      let inside = false;

      for (const ring of rings) {
        for (
          let i = 0, j = ring.length - 1;
          i < ring.length;
          j = i++
        ) {
          const xi = ring[i][0];
          const yi = ring[i][1];
          const xj = ring[j][0];
          const yj = ring[j][1];

          const intersects =
            (yi > py) !== (yj > py) &&
            px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;

          if (intersects) {
            inside = !inside;
          }
        }
      }

      return inside;
    };

    let bestPoint: { x: number; y: number } | null = null;
    let widestInteriorWidth = -1;

    // Test multiple horizontal scanlines.
    const scanlineCount = 200;

    for (let scan = 1; scan < scanlineCount; scan++) {
      const y =
        minY + ((maxY - minY) * scan) / scanlineCount;

      const intersections: number[] = [];

      for (const ring of rings) {
        for (let i = 0; i < ring.length; i++) {
          const next = (i + 1) % ring.length;

          const x1 = ring[i][0];
          const y1 = ring[i][1];
          const x2 = ring[next][0];
          const y2 = ring[next][1];

          if ((y1 > y) !== (y2 > y)) {
            const intersectionX =
              x1 + ((y - y1) * (x2 - x1)) / (y2 - y1);

            intersections.push(intersectionX);
          }
        }
      }

      intersections.sort((a, b) => a - b);

      // Pair intersections according to the even-odd rule.
      for (let i = 0; i + 1 < intersections.length; i += 2) {
        const left = intersections[i];
        const right = intersections[i + 1];

        const width = right - left;

        if (width <= 0 || width <= widestInteriorWidth) {
          continue;
        }

        const candidate = {
          x: (left + right) / 2,
          y
        };

        if (isInsidePolygon(candidate.x, candidate.y)) {
          bestPoint = candidate;
          widestInteriorWidth = width;
        }
      }
    }

    if (!bestPoint) {
      throw new Error(
        'Unable to calculate a point inside the wetland polygon.'
      );
    }

    console.log('\n========== WETLAND INTERIOR POINT ==========');
    console.log({
      point: bestPoint,
      interiorWidth: widestInteriorWidth,
      bounds: {
        minX,
        minY,
        maxX,
        maxY
      }
    });
    console.log('============================================');

    return bestPoint;
  }


  // Method B — Open the correct wetland popup and extract General tab
  async extractGeneralTabForWetland(
    feature: ParcelWetlandFeature
  ): Promise<WetlandPopupExtraction> {
    const attributes = feature.attributes ?? {};

    const getAttribute = (fieldName: string): unknown => {
      return (
        attributes[fieldName] ??
        attributes[`Wetlands_CONUS_East.${fieldName}`] ??
        attributes[`Wetlands.${fieldName}`] ??
        null
      );
    };

    const objectIdValue = getAttribute('OBJECTID');

    if (objectIdValue === null || objectIdValue === undefined) {
      throw new Error(
        'Cannot extract wetland popup: source feature has no OBJECTID.'
      );
    }

    const targetObjectId = String(objectIdValue);

    const nwiIdValue = getAttribute('NWI_ID');

    const nwiId =
      nwiIdValue === null || nwiIdValue === undefined
        ? null
        : String(nwiIdValue);

    const rings = feature.geometry?.rings;

    if (!rings || rings.length === 0) {
      throw new Error(
        `Wetland ${targetObjectId} has no polygon geometry.`
      );
    }

    // Calculate a point safely inside the target wetland.
    const interiorPoint = this.findWetlandInteriorPoint(rings);

    const allPoints = rings.flat();

    const minX = Math.min(...allPoints.map(point => point[0]));
    const maxX = Math.max(...allPoints.map(point => point[0]));
    const minY = Math.min(...allPoints.map(point => point[1]));
    const maxY = Math.max(...allPoints.map(point => point[1]));

    const polygonWidth = maxX - minX;
    const polygonHeight = maxY - minY;

    // Keep the polygon visible while leaving enough room around it.
    const extentWidth = Math.max(polygonWidth * 3, 100);
    const extentHeight = Math.max(polygonHeight * 3, 100);

    console.log('\n========== OPEN TARGET WETLAND ==========');
    console.log('Target OBJECTID:', targetObjectId);
    console.log('NWI ID:', nwiId);
    console.log('Interior point:', interiorPoint);

    // Wait for the ArcGIS map to become available.
    await this.page.waitForFunction(
      () => {
        const map = (window as any).map;
        return !!map && !!map.extent;
      },
      null,
      { timeout: 30000 }
    );

    // Zoom the map to the target wetland polygon.
    await this.page.evaluate(
      async ({ x, y, width, height }) => {
        const map = (window as any).map;
        const Extent = (window as any).esri?.geometry?.Extent;

        if (!map || !Extent || typeof map.setExtent !== 'function') {
          throw new Error(
            'ArcGIS map or Extent constructor is unavailable.'
          );
        }

        const extent = new Extent({
          xmin: x - width / 2,
          ymin: y - height / 2,
          xmax: x + width / 2,
          ymax: y + height / 2,
          spatialReference: map.spatialReference
        });

        await map.setExtent(extent, true);
      },
      {
        x: interiorPoint.x,
        y: interiorPoint.y,
        width: extentWidth,
        height: extentHeight
      }
    );

    // Wait until the new map extent becomes stable.
    await this.page.waitForFunction(
      () => {
        const map = (window as any).map;
        const extent = map?.extent;

        if (!extent) {
          return false;
        }

        const state = window as any;

        const extentKey = [
          extent.xmin,
          extent.ymin,
          extent.xmax,
          extent.ymax
        ]
          .map((value: number) => Number(value).toFixed(3))
          .join('|');

        if (state.__targetWetlandExtentKey !== extentKey) {
          state.__targetWetlandExtentKey = extentKey;
          state.__targetWetlandExtentStableSince = Date.now();
          return false;
        }

        return (
          Date.now() - state.__targetWetlandExtentStableSince >= 500
        );
      },
      null,
      {
        timeout: 30000,
        polling: 100
      }
    );

    // Convert the interior map point into screen coordinates.
    const screenPoint = await this.page.evaluate(
      ({ x, y }) => {
        const map = (window as any).map;
        const Point = (window as any).esri?.geometry?.Point;

        if (!map || !Point || typeof map.toScreen !== 'function') {
          throw new Error('ArcGIS map.toScreen() is unavailable.');
        }

        const mapPoint = new Point(x, y, map.spatialReference);
        const screen = map.toScreen(mapPoint);

        if (
          !screen ||
          !Number.isFinite(screen.x) ||
          !Number.isFinite(screen.y)
        ) {
          throw new Error('Unable to calculate wetland screen coordinates.');
        }

        return {
          x: screen.x,
          y: screen.y
        };
      },
      interiorPoint
    );

    const mapBox = await this.map.boundingBox();

    if (!mapBox) {
      throw new Error('Unable to retrieve the map container bounds.');
    }

    if (
      screenPoint.x < 0 ||
      screenPoint.y < 0 ||
      screenPoint.x >= mapBox.width ||
      screenPoint.y >= mapBox.height
    ) {
      throw new Error(
        `Wetland click point is outside the map: ${JSON.stringify({
          screenPoint,
          mapWidth: mapBox.width,
          mapHeight: mapBox.height
        })}`
      );
    }

    const absoluteX = mapBox.x + screenPoint.x;
    const absoluteY = mapBox.y + screenPoint.y;

    // Preserve the application's Identify behavior but use
    // the configured tolerance.
    const routePattern =
      '**/FWSWetlandsMapper/Wetlands/MapServer/identify**';

    const routeHandler = async (route: Route): Promise<void> => {
      const requestUrl = new URL(route.request().url());

      requestUrl.searchParams.set(
        'tolerance',
        String(this.identifyTolerancePixels)
      );

      await route.continue({
        url: requestUrl.toString()
      });
    };

    let identifyResponse: IdentifyRequestResponse;

    await this.page.route(routePattern, routeHandler);

    try {
      // Capture the Identify response generated by this exact click.
      identifyResponse = await this.clickAndWaitForIdentifyResponse(
        absoluteX,
        absoluteY
      );
    } finally {
      await this.page.unroute(routePattern, routeHandler);
    }

    if (!identifyResponse.response.ok()) {
      throw new Error(
        `Identify request failed with HTTP ${identifyResponse.response.status()}.`
      );
    }

    const responseBody = await identifyResponse.response.text();
    const parsedResponse = parseIdentifyResponse(responseBody);

    if (parsedResponse.error) {
      throw new Error(
        `Identify API error: ${JSON.stringify(parsedResponse.error)}`
      );
    }

    // Only accept the actual wetland polygon layer.
    const layerOneResults = (parsedResponse.results ?? []).filter(
      result => Number(result.layerId) === 1
    );

    const matchingFeature = layerOneResults.find(result => {
      const resultAttributes = result.attributes ?? {};

      const resultObjectId =
        resultAttributes.OBJECTID ??
        resultAttributes['Wetlands_CONUS_East.OBJECTID'] ??
        resultAttributes['Wetlands.OBJECTID'];

      return (
        resultObjectId !== null &&
        resultObjectId !== undefined &&
        String(resultObjectId) === targetObjectId
      );
    });

    if (!matchingFeature) {
      const returnedObjectIds = layerOneResults.map(result => {
        const resultAttributes = result.attributes ?? {};

        return (
          resultAttributes.OBJECTID ??
          resultAttributes['Wetlands_CONUS_East.OBJECTID'] ??
          resultAttributes['Wetlands.OBJECTID'] ??
          null
        );
      });

      throw new Error(
        `Popup selection did not match target wetland OBJECTID ${targetObjectId}. ` +
        `Returned Layer 1 OBJECTIDs: ${JSON.stringify(returnedObjectIds)}`
      );
    }

    console.log(
      `Identify response verified for OBJECTID ${targetObjectId}.`
    );

    // Wait for the actual popup General tab.
    await this.waitForGeneralTab(this.popupTimeoutMs);

    const general = await this.extractGeneralTab();

    // Verify that the displayed popup content corresponds to the
    // target wetland rather than stale content from another selection.
    const expectedWetlandType = getAttribute('WETLAND_TYPE');

    if (
      expectedWetlandType !== null &&
      expectedWetlandType !== undefined &&
      String(expectedWetlandType).trim().toLowerCase() !==
      general.wetlandType.trim().toLowerCase()
    ) {
      throw new Error(
        `General tab wetland type does not match OBJECTID ${targetObjectId}. ` +
        `Expected: ${expectedWetlandType}; Actual: ${general.wetlandType}`
      );
    }

    console.log('\n========== GENERAL TAB EXTRACTION ==========');
    console.log('OBJECTID:', targetObjectId);
    console.log('NWI ID:', nwiId);
    console.log(JSON.stringify(general, null, 2));
    console.log('============================================');

    return {
      objectId: objectIdValue as number | string,
      nwiId,
      attributes,
      general
    };
  }



  // STEP 1: Open website and close disclaimer.
  async open(url: string): Promise<void> {
    await this.page.goto(url, {
      waitUntil: 'domcontentloaded'
    });

    await this.map.waitFor({
      state: 'visible',
      timeout: 60000
    });

    const disclaimer = this.page.locator('#disclaimerModal');

    await disclaimer.waitFor({
      state: 'visible',
      timeout: 15000
    });

    await disclaimer.getByText('x', {
      exact: true
    }).click();

    await expect(disclaimer).toBeHidden();
  }

  // STEP 2: Automatically search the address and capture geocoding responses.
  async searchAddress(address: string): Promise<MapClick> {
    // Open the address search panel.
    await this.page.getByRole('button', {
      name: /Find Location/i
    }).click();

    await expect(this.addressSearch).toBeVisible();

    // Type the address at a human-visible pace so the autocomplete flow
    // is observable when the test runs in headed mode.
    await this.addressSearch.pressSequentially(address, {
      delay: 300
    });

    // Allow ArcGIS suggestions to load.
    await this.page.waitForTimeout(1500);

    await this.addressSearch.press('ArrowDown');
    await this.addressSearch.press('Enter');

    // Listen for the actual geocoding result before clicking Go.
    const geocodeResponsePromise = this.page.waitForResponse(
      response =>
        response.url().includes('GeocodeServer/findAddressCandidates') &&
        response.status() === 200,
      { timeout: 30000 }
    );

    // Submit the selected address.
    await this.page.getByText('Go', {
      exact: true
    }).click();

    // Get the geocoding response.
    const geocodeResponse = await geocodeResponsePromise;

    const geocodeData = await geocodeResponse.json() as {
      candidates?: Array<{
        address?: string;
        score?: number;
        location?: {
          x: number;
          y: number;
        };
      }>;
    };

    if (!geocodeData.candidates || geocodeData.candidates.length === 0) {
      throw new Error(
        `No geocoding candidates returned for address: ${address}`
      );
    }

    // Select the highest-scoring valid candidate.
    const candidate = [...geocodeData.candidates]
      .filter(item =>
        item.location &&
        Number.isFinite(item.location.x) &&
        Number.isFinite(item.location.y)
      )
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0];

    if (!candidate?.location) {
      throw new Error(
        `No valid coordinates returned for address: ${address}`
      );
    }

    console.log('Geocoded address:', candidate.address);
    console.log('Geocoding score:', candidate.score);
    console.log('Geographic coordinates:', candidate.location);

    // Close any visible address-search dismissal messages.
    const dismissButtons = this.page.getByRole('button', {
      name: /Dismiss/i
    });

    const dismissCount = await dismissButtons.count();

    for (let i = 0; i < dismissCount; i++) {
      const dismissButton = dismissButtons.nth(i);

      if (await dismissButton.isVisible()) {
        await dismissButton.click();
      }
    }

    await this.map.waitFor({
      state: 'visible'
    });

    // First, wait until the current map extent contains the geocoded location.
    await this.page.waitForFunction(
      ({ x, y }) => {
        const map = (window as any).map;
        const extent = map?.extent;

        return (
          !!extent &&
          x >= extent.xmin &&
          x <= extent.xmax &&
          y >= extent.ymin &&
          y <= extent.ymax
        );
      },
      candidate.location,
      { timeout: 20000 }
    );

    // CHANGE 1:
    // Wait until the map has completed its zoom animation.
    //
    // Checking only whether the address is inside the map extent
    // is insufficient because the initial map extent may also contain
    // the address before the zoom animation has completed.
    //
    // We wait until:
    // 1. The address is still inside the map extent.
    // 2. The map is sufficiently zoomed in.
    // 3. The map extent remains unchanged for at least 500 ms.
    await this.page.waitForFunction(
      ({ x, y }) => {
        const map = (window as any).map;
        const extent = map?.extent;

        if (
          !extent ||
          x < extent.xmin ||
          x > extent.xmax ||
          y < extent.ymin ||
          y > extent.ymax
        ) {
          return false;
        }

        const extentWidth = extent.xmax - extent.xmin;

        // The map should be sufficiently zoomed in
        // for address-level selection.
        if (extentWidth > 10000) {
          return false;
        }

        // Check whether the map extent remains unchanged.
        const state = window as any;

        const extentKey = [
          extent.xmin,
          extent.ymin,
          extent.xmax,
          extent.ymax
        ]
          .map((value: number) => Number(value).toFixed(2))
          .join('|');

        if (state.__wetlandExtentKey !== extentKey) {
          state.__wetlandExtentKey = extentKey;
          state.__wetlandExtentStableSince = Date.now();

          return false;
        }

        return (
          Date.now() - state.__wetlandExtentStableSince >= 500
        );
      },
      candidate.location,
      {
        timeout: 30000,
        polling: 100
      }
    );

    console.log(
      'Map zoom completed. Current map extent is stable.'
    );

    // Convert geographic coordinates into map-relative screen coordinates.
    // Also convert the screen coordinates back into map coordinates.
    const mapClick = await this.page.evaluate(
      ({ x, y }) => {
        const map = (window as any).map;
        const Point = (window as any).esri?.geometry?.Point;

        if (!map || typeof map.toScreen !== 'function') {
          throw new Error('ArcGIS map.toScreen() is not available.');
        }

        if (typeof map.toMap !== 'function') {
          throw new Error('ArcGIS map.toMap() is not available.');
        }

        if (!Point) {
          throw new Error(
            'ArcGIS esri.geometry.Point is not available.'
          );
        }

        const geographicPoint = new Point(
          x,
          y,
          map.spatialReference
        );

        const screenPoint = map.toScreen(geographicPoint);

        const reversePoint = map.toMap(
          new Point(screenPoint.x, screenPoint.y)
        );

        return {
          x: screenPoint.x,
          y: screenPoint.y,

          diagnostic: {
            mapExtent: map.extent?.toJson?.() ?? null,
            mapWidth: map.width,
            mapHeight: map.height,
            mapSpatialReference:
              map.spatialReference?.wkid ?? null,

            screenPoint: {
              x: screenPoint.x,
              y: screenPoint.y
            },

            reverseMapPoint: reversePoint
              ? {
                x: reversePoint.x,
                y: reversePoint.y
              }
              : null,

            originalGeographicPoint: {
              x,
              y
            }
          }
        };
      },
      candidate.location
    );

    // Validate the calculated coordinates against the actual map dimensions.
    const mapBox = await this.map.boundingBox();

    if (!mapBox) {
      throw new Error(
        'Unable to retrieve the map container dimensions.'
      );
    }

    if (
      !Number.isFinite(mapClick.x) ||
      !Number.isFinite(mapClick.y) ||
      mapClick.x < 0 ||
      mapClick.y < 0 ||
      mapClick.x > mapBox.width ||
      mapClick.y > mapBox.height
    ) {
      throw new Error(
        `Calculated map coordinates are outside the map: ${JSON.stringify({
          mapClick,
          mapWidth: mapBox.width,
          mapHeight: mapBox.height
        })}`
      );
    }

    console.log('\n========== DYNAMIC MAP COORDINATES ==========');

    console.log({
      address,
      geocodedAddress: candidate.address,
      geographicCoordinates: candidate.location,
      mapClickCoordinates: {
        x: mapClick.x,
        y: mapClick.y
      },
      mapDimensions: {
        width: mapBox.width,
        height: mapBox.height
      }
    });

    // Detailed coordinate conversion diagnostics.
    console.log('\n========== COORDINATE CONVERSION DIAGNOSTICS ==========');

    console.log(
      JSON.stringify(mapClick.diagnostic, null, 2)
    );

    return mapClick;
  }

  // Capture the map coordinate represented by the screen position
  // immediately before clicking. This helps detect map movement or
  // differences between the calculated screen position and actual map.
  private async captureMapPositionBeforeClick(
    coordinates: MapClick
  ): Promise<unknown> {
    const diagnostics = await this.page.evaluate(
      ({ x, y }) => {
        const map = (window as any).map;
        const Point = (window as any).esri?.geometry?.Point;

        if (!map || typeof map.toMap !== 'function' || !Point) {
          throw new Error(
            'Unable to capture map position: ArcGIS map.toMap() or Point is unavailable.'
          );
        }

        const screenPoint = new Point(x, y);
        const mapPoint = map.toMap(screenPoint);

        return {
          screenCoordinates: {
            x,
            y
          },

          mapCoordinatesAtClick: mapPoint
            ? {
              x: mapPoint.x,
              y: mapPoint.y
            }
            : null,

          mapExtentAtClick: map.extent?.toJson?.() ?? null,
          mapWidth: map.width,
          mapHeight: map.height,
          mapSpatialReference: map.spatialReference?.wkid ?? null
        };
      },
      {
        x: coordinates.x,
        y: coordinates.y
      }
    );

    console.log('\n========== MAP POSITION BEFORE CLICK ==========');
    console.log(JSON.stringify(diagnostics, null, 2));

    return diagnostics;
  }

  // Wait for the exact Identify request generated by the current map click.
  //
  // Request and response event listeners are registered BEFORE the click.
  // The response must belong to the exact Request object captured for
  // this attempt. A delayed response from an earlier attempt cannot match.
  //
  // The 30-second timeout covers the complete click-to-response operation.
  private async clickAndWaitForIdentifyResponse(
    absoluteX: number,
    absoluteY: number
  ): Promise<IdentifyRequestResponse> {
    return new Promise<IdentifyRequestResponse>((resolve, reject) => {
      let identifyRequest: Request | null = null;
      let settled = false;

      const cleanup = (): void => {
        clearTimeout(timeoutHandle);

        this.page.off('request', onRequest);
        this.page.off('response', onResponse);
        this.page.off('requestfailed', onRequestFailed);
      };

      const finish = (
        error: Error | null,
        result?: IdentifyRequestResponse
      ): void => {
        if (settled) {
          return;
        }

        settled = true;
        cleanup();

        if (error) {
          reject(error);
          return;
        }

        if (!result) {
          reject(
            new Error(
              'Identify request completed without a result.'
            )
          );
          return;
        }

        resolve(result);
      };

      const onRequest = (request: Request): void => {
        if (
          !identifyRequest &&
          request.url().includes(this.identifyEndpoint)
        ) {
          identifyRequest = request;

          console.log(
            `Identify request captured: ${request.method()} ${request.url()}`
          );
        }
      };

      const onResponse = (response: Response): void => {
        if (
          identifyRequest &&
          response.request() === identifyRequest
        ) {
          console.log(
            `Matching Identify response received: HTTP ${response.status()}`
          );

          finish(null, {
            request: identifyRequest,
            response
          });
        }
      };

      const onRequestFailed = (request: Request): void => {
        if (
          identifyRequest &&
          request === identifyRequest
        ) {
          finish(
            new Error(
              `Identify request failed: ${request.failure()?.errorText ?? 'Unknown network error'
              }`
            )
          );
        }
      };

      const timeoutHandle = setTimeout(() => {
        finish(
          new Error(
            `Identify request/response timeout: No matching Identify ` +
            `response received within ${this.identifyTimeoutMs / 1000} seconds.`
          )
        );
      }, this.identifyTimeoutMs);

      // Register listeners before performing the map click.
      this.page.on('request', onRequest);
      this.page.on('response', onResponse);
      this.page.on('requestfailed', onRequestFailed);

      console.log(
        'Waiting for the Identify request generated by the current map click...'
      );

      // Start the map click only after listeners have been registered.
      this.page.mouse.click(absoluteX, absoluteY).catch(error => {
        finish(
          error instanceof Error
            ? error
            : new Error(String(error))
        );
      });
    });
  }

  // STEP 3: Select a map location and capture GIS Identify response.
  // Retry only when the GIS response is missing or invalid.
  // A slow popup after a valid GIS response does not trigger another click.
  async selectMapFeature(
    coordinates: MapClick
  ): Promise<WetlandIdentifyFeature[]> {
    const capturedRequests: Array<{
      method: string;
      url: string;
      resourceType: string;
    }> = [];

    const capturedResponses: Array<{
      url: string;
      status: number;
      resourceType: string;
      contentType: string;
    }> = [];

    const capturedFailures: Array<{
      url: string;
      errorText: string;
    }> = [];

    const capturedFinishedRequests: string[] = [];
    const attemptDiagnostics: IdentifyAttemptDiagnostic[] = [];

    const requestListener = (request: Request): void => {
      if (request.url().includes(this.identifyEndpoint)) {
        capturedRequests.push({
          method: request.method(),
          url: request.url(),
          resourceType: request.resourceType()
        });
      }
    };

    const responseListener = (response: Response): void => {
      if (response.url().includes(this.identifyEndpoint)) {
        capturedResponses.push({
          url: response.url(),
          status: response.status(),
          resourceType: response.request().resourceType(),
          contentType: response.headers()['content-type'] ?? ''
        });

        console.log(
          `Identify response event: HTTP ${response.status()}`
        );
      }
    };

    const requestFinishedListener = (request: Request): void => {
      if (request.url().includes(this.identifyEndpoint)) {
        capturedFinishedRequests.push(request.url());
      }
    };

    const requestFailedListener = (request: Request): void => {
      if (request.url().includes(this.identifyEndpoint)) {
        capturedFailures.push({
          url: request.url(),
          errorText: request.failure()?.errorText ?? 'Unknown error'
        });
      }
    };

    this.page.on('request', requestListener);
    this.page.on('response', responseListener);
    this.page.on('requestfinished', requestFinishedListener);
    this.page.on('requestfailed', requestFailedListener);

    let successfulResponse: Response | null = null;
    let successfulResponseBody = '';
    let successfulParsedResponse: IdentifyApiResponse = {};
    let successfulFeatures: WetlandIdentifyFeature[] = [];
    let successfulMapExtent: string | null = null;

    let mapBounds: {
      x: number;
      y: number;
      width: number;
      height: number;
    } | null = null;

    let initialHitTest: unknown = null;
    let finalHitTest: unknown = null;
    let mapPositionBeforeClick: unknown = null;
    let actualClickCoordinates: MapClick | null = null;

    let popupReady = false;
    let popupReadinessError: string | null = null;
    let lastError: string | null = 'No Identify attempt was completed.';

    const overallStart = Date.now();

    // Modify the Identify request generated by the application.
    // This changes only the tolerance parameter; all other
    // request parameters remain unchanged.
    const identifyRoutePattern =
      '**/FWSWetlandsMapper/Wetlands/MapServer/identify**';

    const identifyRouteHandler = async (route: Route): Promise<void> => {
      const requestUrl = new URL(route.request().url());

      requestUrl.searchParams.set(
        'tolerance',
        String(this.identifyTolerancePixels)
      );

      console.log(
        `Identify tolerance updated to ${this.identifyTolerancePixels} pixels.`
      );

      await route.continue({
        url: requestUrl.toString()
      });
    };

    await this.page.route(
      identifyRoutePattern,
      identifyRouteHandler
    );

    try {
      await this.map.waitFor({
        state: 'visible',
        timeout: 30000
      });

      // Get the original geocoded address coordinates.
      const originalPoint =
        coordinates.diagnostic?.originalGeographicPoint;

      if (!originalPoint) {
        throw new Error(
          'Original geocoded coordinates are missing from MapClick diagnostics.'
        );
      }

      // Keep this direct GIS query for validating the actual address point.
      try {
        await this.inspectWetlandLayerAtPoint(originalPoint);
      } catch (error) {
        console.warn(
          'WARNING: Wetland layer diagnostic query failed. ' +
          'Continuing with map identification.',
          error
        );
      }
      await this.inspectNearbyWetlandFeatures(originalPoint);
      await this.inspectDistanceToNearbyWetlands(originalPoint);

      // CHANGE 2:
      // Recalculate screen coordinates using the CURRENT map extent.
      //
      // Do not reuse coordinates.x and coordinates.y calculated earlier
      // in searchAddress(), because the map may have changed its extent
      // between the address search and the actual map click.
      const currentMapClick = await this.page.evaluate(
        ({ x, y }) => {
          const map = (window as any).map;
          const Point = (window as any).esri?.geometry?.Point;

          if (!map || !Point || !map.extent) {
            throw new Error(
              'ArcGIS map, Point or current map extent is unavailable.'
            );
          }

          const extent = map.extent;
          const extentWidth = extent.xmax - extent.xmin;

          // Ensure the map is sufficiently zoomed in.
          if (extentWidth > 10000) {
            throw new Error(
              `Map is not sufficiently zoomed in. ` +
              `Current extent width: ${extentWidth} metres.`
            );
          }

          // Convert the original geocoded point into current screen coordinates.
          const geographicPoint = new Point(
            x,
            y,
            map.spatialReference
          );

          const screenPoint = map.toScreen(geographicPoint);

          // Convert the screen coordinates back into map coordinates
          // to validate the conversion.
          const reversePoint = map.toMap(
            new Point(screenPoint.x, screenPoint.y)
          );

          if (!reversePoint) {
            throw new Error(
              'Unable to convert the calculated screen coordinates back to map coordinates.'
            );
          }

          const differenceX = Math.abs(reversePoint.x - x);
          const differenceY = Math.abs(reversePoint.y - y);

          const pixelResolution = Math.max(
            extentWidth / map.width,
            (extent.ymax - extent.ymin) / map.height
          );

          const allowedError = pixelResolution * 1.5;

          const roundTripError = Math.sqrt(
            differenceX * differenceX +
            differenceY * differenceY
          );

          if (roundTripError > allowedError) {
            throw new Error(
              `Coordinate conversion validation failed. ` +
              `Round-trip error: ${roundTripError} metres. ` +
              `Allowed error: ${allowedError} metres.`
            );
          }

          return {
            x: screenPoint.x,
            y: screenPoint.y,

            originalPoint: {
              x,
              y
            },

            reversePoint: {
              x: reversePoint.x,
              y: reversePoint.y
            },

            roundTripError,
            allowedError,
            pixelResolution,

            mapExtent: extent.toJson(),
            mapWidth: map.width,
            mapHeight: map.height
          };
        },
        originalPoint
      );

      console.log(
        '\n========== CURRENT MAP CLICK COORDINATES =========='
      );

      console.log(
        JSON.stringify(currentMapClick, null, 2)
      );

      // Retrieve the map's actual browser position and dimensions.
      const mapBox = await this.map.boundingBox();

      if (!mapBox) {
        throw new Error('Unable to retrieve map dimensions.');
      }

      mapBounds = {
        x: mapBox.x,
        y: mapBox.y,
        width: mapBox.width,
        height: mapBox.height
      };

      // Use freshly calculated coordinates, not the old coordinates.
      const clickCoordinates: MapClick = {
        x: currentMapClick.x,
        y: currentMapClick.y
      };

      actualClickCoordinates = clickCoordinates;

      if (
        !Number.isFinite(clickCoordinates.x) ||
        !Number.isFinite(clickCoordinates.y) ||
        clickCoordinates.x < 0 ||
        clickCoordinates.y < 0 ||
        clickCoordinates.x >= mapBox.width ||
        clickCoordinates.y >= mapBox.height
      ) {
        throw new Error(
          `Current map coordinates are outside the map: ${JSON.stringify({
            clickCoordinates,
            mapWidth: mapBox.width,
            mapHeight: mapBox.height
          })}`
        );
      }

      const absoluteX = mapBox.x + clickCoordinates.x;
      const absoluteY = mapBox.y + clickCoordinates.y;

      console.log(
        `Map selection coordinates: X=${clickCoordinates.x}, Y=${clickCoordinates.y}`
      );

      // Capture the current map position using the freshly calculated coordinates.
      mapPositionBeforeClick =
        await this.captureMapPositionBeforeClick(clickCoordinates);

      for (
        let attempt = 1;
        attempt <= this.maxIdentifyAttempts;
        attempt++
      ) {
        const attemptStart = Date.now();
        const startedAt = new Date().toISOString();

        let attemptRequest: Request | null = null;
        let attemptResponse: Response | null = null;
        let attemptBody = '';
        let attemptParsed: IdentifyApiResponse = {};
        let attemptFeatures: WetlandIdentifyFeature[] = [];
        let attemptError: string | null = null;

        let originalPointerEvents: string | null = null;
        let panelPointerEventsChanged = false;

        console.log(
          `Identify attempt ${attempt}/${this.maxIdentifyAttempts} started.`
        );

        try {
          // Check which element will receive the map click.
          initialHitTest = await this.page.evaluate(
            ({ x, y }) => {
              const target = document.elementFromPoint(x, y);
              const mapElement = document.querySelector('#mapDiv_gc');

              return {
                tagName: target?.tagName ?? null,
                id: target?.id ?? null,
                className:
                  typeof target?.className === 'string'
                    ? target.className
                    : null,
                insideMap: !!target && !!mapElement?.contains(target),
                insideWetlandPanel: !!target?.closest('#wetlandDiv')
              };
            },
            {
              x: absoluteX,
              y: absoluteY
            }
          );

          console.log('Map hit test:', initialHitTest);

          const hitTest = initialHitTest as {
            insideMap: boolean;
            insideWetlandPanel: boolean;
          };

          if (!hitTest.insideMap && hitTest.insideWetlandPanel) {
            const wetlandPanel = this.page.locator('#wetlandDiv');

            originalPointerEvents = await wetlandPanel.evaluate(
              element => (element as HTMLElement).style.pointerEvents
            );

            await wetlandPanel.evaluate(element => {
              (element as HTMLElement).style.pointerEvents = 'none';
            });

            panelPointerEventsChanged = true;

            finalHitTest = await this.page.evaluate(
              ({ x, y }) => {
                const target = document.elementFromPoint(x, y);

                return {
                  tagName: target?.tagName ?? null,
                  id: target?.id ?? null,
                  insideMap: !!target &&
                    !!document.querySelector('#mapDiv_gc')?.contains(target)
                };
              },
              {
                x: absoluteX,
                y: absoluteY
              }
            );

            console.log(
              'Hit test after panel adjustment:',
              finalHitTest
            );

            const finalResult = finalHitTest as {
              insideMap: boolean;
            };

            if (!finalResult.insideMap) {
              throw new Error(
                'The map is still blocked after adjusting #wetlandDiv.'
              );
            }
          } else if (!hitTest.insideMap) {
            throw new Error(
              'The map click is blocked by an unexpected element. ' +
              `Hit test: ${JSON.stringify(initialHitTest)}`
            );
          }

          console.log(
            `Waiting up to ${this.identifyTimeoutMs / 1000} seconds ` +
            'for this attempt’s Identify request and matching response...'
          );

          // This method registers its event listeners before clicking.
          // It returns only when the exact request receives its response.
          const identifyResult =
            await this.clickAndWaitForIdentifyResponse(
              absoluteX,
              absoluteY
            );

          attemptRequest = identifyResult.request;
          attemptResponse = identifyResult.response;

          console.log(
            `Matching Identify response received in ` +
            `${Date.now() - attemptStart} ms.`
          );

          if (!attemptResponse.ok()) {
            throw new Error(
              `GIS Identify API returned HTTP ${attemptResponse.status()}.`
            );
          }

          attemptBody = await attemptResponse.text();
          attemptParsed = parseIdentifyResponse(attemptBody);

          console.log('\n========== RAW IDENTIFY RESPONSE ==========');
          console.log(attemptBody);

          console.log('\n========== IDENTIFY RESULT SUMMARY ==========');

          console.log(
            JSON.stringify(
              (attemptParsed.results ?? []).map(feature => ({
                layerId: feature.layerId,
                layerName: feature.layerName,
                value: feature.value,
                attributes: feature.attributes
              })),
              null,
              2
            )
          );

          if (attemptParsed.error) {
            throw new Error(
              `GIS Identify error: ${attemptParsed.error.message ?? 'Unknown GIS error'
              } (Code: ${attemptParsed.error.code ?? 'Unknown'})`
            );
          }

          const identifyResults = attemptParsed.results ?? [];

          console.log('\n========== IDENTIFY RESPONSE DETAILS ==========');

          console.log(
            'Total GIS results:',
            identifyResults.length
          );

          console.log(
            'Complete Identify results:',
            JSON.stringify(identifyResults, null, 2)
          );

          console.log(
            'Returned layer IDs:',
            identifyResults.map(feature => feature.layerId)
          );

          console.log('===============================================\n');

          // IMPORTANT:
          // Layer 1 = Wetlands_CONUS_East.
          // Layer 6 = Wetlands_Project_Metadata.
          //
          // Do not accept Layer 6 as a wetland feature.
          attemptFeatures = identifyResults.filter(
            feature => Number(feature.layerId) === 1
          );

          console.log(
            '\n========== WETLAND LAYER VALIDATION =========='
          );

          console.log(
            'Actual wetland features (Layer 1):',
            attemptFeatures.length
          );

          console.log(
            'Other GIS results:',
            JSON.stringify(
              identifyResults
                .filter(feature => Number(feature.layerId) !== 1)
                .map(feature => ({
                  layerId: feature.layerId,
                  layerName: feature.layerName,
                  value: feature.value
                })),
              null,
              2
            )
          );

          console.log('==============================================\n');

          if (attemptFeatures.length === 0) {
            throw new Error(
              'Identify response did not contain a Layer 1 ' +
              'Wetlands_CONUS_East feature. ' +
              'Other returned layers are not accepted as wetland features.'
            );
          }

          // A valid GIS response has been received.
          // Do not repeat the map click merely because the popup is slow.
          successfulResponse = attemptResponse;
          successfulResponseBody = attemptBody;
          successfulParsedResponse = attemptParsed;
          successfulFeatures = attemptFeatures;

          const requestUrl = new URL(attemptResponse.url());

          successfulMapExtent =
            requestUrl.searchParams.get('mapExtent');

          lastError = null;

          attemptDiagnostics.push({
            attempt,
            startedAt,
            durationMs: Date.now() - attemptStart,
            requestUrl: attemptRequest.url(),
            requestMethod: attemptRequest.method(),
            status: attemptResponse.status(),
            responseReceived: true,
            responseFeatureCount: identifyResults.length,
            wetlandFeatureCount: attemptFeatures.length,
            error: null
          });

          console.log(
            `Valid wetland response received. ` +
            `Wetland feature count: ${attemptFeatures.length}.`
          );

          break;
        } catch (error) {
          attemptError =
            error instanceof Error
              ? error.message
              : String(error);

          lastError = attemptError;

          attemptDiagnostics.push({
            attempt,
            startedAt,
            durationMs: Date.now() - attemptStart,
            requestUrl: attemptRequest?.url() ?? null,
            requestMethod: attemptRequest?.method() ?? null,
            status: attemptResponse?.status() ?? null,
            responseReceived: attemptResponse !== null,
            responseFeatureCount:
              attemptParsed.results?.length ?? 0,
            wetlandFeatureCount: attemptFeatures.length,
            error: attemptError
          });

          console.error(
            `Identify attempt ${attempt} failed: ${attemptError}`
          );

          if (attempt < this.maxIdentifyAttempts) {
            console.log('Preparing controlled retry...');
          }
        } finally {
          // Always restore the panel's original inline setting.
          if (panelPointerEventsChanged) {
            await this.page.locator('#wetlandDiv').evaluate(
              (element, originalValue) => {
                (element as HTMLElement).style.pointerEvents =
                  originalValue ?? '';
              },
              originalPointerEvents
            ).catch(() => undefined);
          }
        }

        if (successfulResponse) {
          break;
        }

        if (attempt < this.maxIdentifyAttempts) {
          await this.page.waitForTimeout(1000);
        }
      }
    } finally {
      await this.page.unroute(
        identifyRoutePattern,
        identifyRouteHandler
      );

      this.page.off('request', requestListener);
      this.page.off('response', responseListener);
      this.page.off('requestfinished', requestFinishedListener);
      this.page.off('requestfailed', requestFailedListener);
    }

    // The popup is a secondary UI confirmation.
    // Its delay must not invalidate a successful GIS API response.
    if (successfulResponse && successfulFeatures.length > 0) {
      const popupStart = Date.now();

      try {
        await this.waitForGeneralTab(this.popupTimeoutMs);

        popupReady = true;

        console.log(
          `General tab became ready in ${Date.now() - popupStart} ms.`
        );
      } catch (error) {
        popupReadinessError =
          error instanceof Error
            ? error.message
            : String(error);

        console.warn(
          'GIS data is valid, but General tab content is not ready yet: ' +
          popupReadinessError
        );
      }
    }

    const diagnosticData = {
      capturedAt: new Date().toISOString(),
      totalDurationMs: Date.now() - overallStart,

      // Original coordinates returned by searchAddress().
      configuredCoordinates: coordinates,

      // Fresh coordinates used for the actual map click.
      actualClickCoordinates,

      coordinateConversionDiagnostics:
        coordinates.diagnostic ?? null,

      mapPositionBeforeClick,

      mapBounds,
      mapExtent: successfulMapExtent,

      initialHitTest,
      finalHitTest,

      retryConfiguration: {
        maxAttempts: this.maxIdentifyAttempts,
        responseTimeoutMs: this.identifyTimeoutMs
      },

      attempts: attemptDiagnostics,

      capturedRequests,
      capturedResponses,
      capturedFinishedRequests,
      capturedFailures,

      identifyResponseDetails: {
        received: successfulResponse !== null,
        status: successfulResponse?.status() ?? null,
        resourceType:
          successfulResponse?.request().resourceType() ?? null,
        totalResultCount:
          successfulParsedResponse.results?.length ?? 0,
        wetlandFeatureCount: successfulFeatures.length
      },

      applicationResponse: {
        generalTabReady: popupReady,
        popupReadinessError
      },

      lastError,

      identifyResponseData: successfulResponse
        ? {
          url: successfulResponse.url(),
          status: successfulResponse.status(),
          contentType:
            successfulResponse.headers()['content-type'] ?? '',
          body: successfulResponseBody
        }
        : null
    };

    const diagnosticDirectory = path.join(
      process.cwd(),
      'test-results',
      'diagnostics'
    );

    fs.mkdirSync(diagnosticDirectory, {
      recursive: true
    });

    fs.writeFileSync(
      path.join(diagnosticDirectory, 'map-structure.json'),
      JSON.stringify(diagnosticData, null, 2),
      'utf-8'
    );

    console.log(
      'IDENTIFY DIAGNOSTICS:',
      JSON.stringify(diagnosticData, null, 2)
    );

    if (!successfulResponse || successfulFeatures.length === 0) {
      throw new Error(
        `Unable to identify a valid wetland feature after ` +
        `${this.maxIdentifyAttempts} attempts. Last error: ${lastError}. ` +
        'Check test-results/diagnostics/map-structure.json.'
      );
    }

    console.log(
      `Successfully extracted ${successfulFeatures.length} wetland feature(s).`
    );

    return successfulFeatures;
  }

  // STEP 4: Wait until General tab fields are visible AND populated.
  private async waitForGeneralTab(
    timeout = 30000
  ): Promise<void> {
    await expect(this.generalInfo).toBeVisible({
      timeout
    });

    const requiredFields = [
      '#acreage',
      '#wetlandType',
      '#wetlandCode'
    ];

    for (const selector of requiredFields) {
      const field = this.generalInfo.locator(selector);

      await expect(field).toBeVisible({
        timeout
      });

      await expect(field).not.toHaveText(/^\s*$/, {
        timeout
      });
    }
  }

  // STEP 5: Extract only General tab information.
  async extractGeneralTab(): Promise<WetlandDetails> {
    await this.waitForGeneralTab(30000);

    const acreageText = (
      await this.generalInfo.locator('#acreage').innerText()
    ).trim();

    const wetlandType = (
      await this.generalInfo.locator('#wetlandType').innerText()
    ).trim();

    const classification = (
      await this.generalInfo.locator('#wetlandCode').innerText()
    ).trim();

    const imageScaleLocator = this.generalInfo
      .locator('#imageScalePopup b')
      .first();

    const imageryTypeLocator = this.generalInfo
      .locator('#sourceTypePopup b')
      .nth(0);

    const imageYearLocator = this.generalInfo
      .locator('#sourceTypePopup b')
      .nth(1);

    await expect(imageScaleLocator).not.toHaveText(/^\s*$/);
    await expect(imageryTypeLocator).not.toHaveText(/^\s*$/);
    await expect(imageYearLocator).not.toHaveText(/^\s*$/);

    const imageScale = (
      await imageScaleLocator.innerText()
    ).trim();

    const imageryType = (
      await imageryTypeLocator.innerText()
    ).trim();

    const imageYearText = (
      await imageYearLocator.innerText()
    ).trim();

    const acreage = Number(acreageText);
    const imageYear = Number(imageYearText);

    if (
      Number.isNaN(acreage) ||
      Number.isNaN(imageYear) ||
      !wetlandType ||
      !classification ||
      !imageScale ||
      !imageryType
    ) {
      throw new Error(
        'Invalid or incomplete information extracted from General tab. ' +
        JSON.stringify({
          acreageText,
          wetlandType,
          classification,
          imageScale,
          imageryType,
          imageYearText
        })
      );
    }

    return {
      acreage,
      wetlandType,
      classification,
      imageScale,
      imageryType,
      imageYear,

      generalDescription:
        `This ${acreageText} acre ${wetlandType} habitat ` +
        `is classified as a ${classification}.`,

      imageryDescription:
        `The wetlands and deepwater habitats in this area ` +
        `were photo interpreted using ${imageScale} scale, ` +
        `${imageryType} imagery from ${imageYearText}.`
    };
  }
}

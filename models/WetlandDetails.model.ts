
export interface WetlandDetails {
    acreage: number;
    wetlandType: string;
    classification: string;
    imageScale: string;
    imageryType: string;
    imageYear: number;
    generalDescription: string;
    imageryDescription: string;
}

export interface WetlandIdentifyFeature {
    layerId: number;
    layerName: string;
    displayFieldName?: string;
    value?: string;
    attributes: Record<string, unknown>;
    geometryType?: string;
    geometry?: unknown;
}

export interface ParcelPolygonGeometry {
    rings: number[][][];
    spatialReference?: {
        wkid?: number;
        latestWkid?: number;
    };
}

export interface ParcelDetails {
    parcelId: string;
    propertyAddress: string;
    district: string | null;
    geometry: ParcelPolygonGeometry;
}

export interface WetlandExtractionResult {
    featureId: string;
    address: string;
    extractedAt: string;
    wetlandFeatures: WetlandIdentifyFeature[];
    general: WetlandDetails | null;
}


export interface ParcelWetlandFeature {
    attributes: Record<string, unknown>;
    geometry?: {
        rings: number[][][];
        spatialReference?: {
            wkid?: number;
            latestWkid?: number;
        };
    };
}

export interface WetlandPopupExtraction {
    objectId: number | string;
    nwiId: string | null;
    attributes: Record<string, unknown>;
    general: WetlandDetails;
}

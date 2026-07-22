export interface Edi214Input {
  shipmentId: string;
  carrierCode: string;
  statusCode: string;
  reasonCode?: string;
  occurredAt: Date;
  location?: {
    city?: string;
    state?: string;
    country?: string;
  };
  referenceNumber?: string;
  remark?: string;
}

export interface EdiEnvelope {
  senderId: string;
  receiverId: string;
  controlNumber: number;
}

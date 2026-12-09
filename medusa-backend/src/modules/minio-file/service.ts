import { AbstractFileProviderService, MedusaError } from '@medusajs/framework/utils';
import { Logger } from '@medusajs/framework/types';
import { 
  ProviderUploadFileDTO,
  ProviderDeleteFileDTO,
  ProviderFileResultDTO,
  ProviderGetFileDTO
} from '@medusajs/framework/types';
import { Client } from 'minio';
import path from 'path';
import { ulid } from 'ulid';

type InjectedDependencies = {
  logger: Logger
}

interface MinioServiceConfig {
  endPoint: string
  accessKey: string
  secretKey: string
  bucket?: string
  region?: string
  publicUrl?: string
}

export interface MinioFileProviderOptions {
  endPoint: string
  accessKey: string
  secretKey: string
  bucket?: string
  /**
   * Jiné S3 úložiště než vlastní MinIO — Cloudflare R2 (14. 10. 2026). Bucket
   * už existuje a spravuje se v Cloudflaru, veřejný je přes vlastní doménu:
   * adresa souboru je pak `${publicUrl}/${klíč}` (bez názvu bucketu v cestě),
   * bucket se nezakládá, politiky se nenastavují a nahrání nenese ACL — R2 nic
   * z toho nezná. Název souboru (slug, oprava diakritiky) zůstává stejný jako
   * u MinIO, proto i klíče po kopii z MinIO sedí 1:1.
   */
  publicUrl?: string
  /** R2 chce `auto`. U vlastního MinIO se nevyplňuje. */
  region?: string
  /**
   * Bucket BEZ veřejné domény pro doklady s osobními údaji (`access: "private"`).
   * Bez něj jde všechno do veřejného bucketu jako dřív. Viz lib/private-files.ts.
   */
  privateBucket?: string
  /** Veřejná adresa backendu — soukromý soubor má adresu `…/admin/soubory?klic=`. */
  privateUrlBase?: string
}

import { connectionOf } from './connection';
import { PRIVATE_KEY_PREFIX, privateFileUrl } from '../../lib/private-files';

export { connectionOf }

type Access = { access?: 'public' | 'private' }

const DEFAULT_BUCKET = 'medusa-media'

/**
 * Undo a UTF-8 name that was read as latin1 — „dárkový" arriving as „dÃ¡rkovÃ½".
 *
 * Medusa's /admin/uploads parses the multipart body with busboy's default
 * charset, so every filename with a Czech letter reaches the provider mangled.
 * Re-reading those bytes as UTF-8 restores the name; if the result does not
 * round-trip (the name was never mojibake), the original is kept untouched.
 */
const repairMojibake = (name: string): string => {
  if (!/[\u00c0-\u00ff]/.test(name)) return name
  try {
    const repaired = Buffer.from(name, 'latin1').toString('utf8')
    if (repaired.includes('\ufffd')) return name
    return Buffer.from(repaired, 'utf8').toString('latin1') === name
      ? repaired
      : name
  } catch {
    return name
  }
}

/** Diacritics folded away, everything else that is not ASCII replaced. */
const toAscii = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, '_')

/**
 * A filename an S3 key, a URL and a human can all live with: ASCII, lowercase,
 * single dashes, no spaces. Names that fold away to nothing (all-emoji, all-CJK)
 * still get a key, because the ulid that follows makes it unique either way.
 */
const slugifyFilename = (value: string): string =>
  toAscii(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'soubor'

/**
 * Service to handle file storage using MinIO.
 */
class MinioFileProviderService extends AbstractFileProviderService {
  static identifier = 'minio-file'
  protected readonly config_: MinioServiceConfig
  protected readonly logger_: Logger
  protected client: Client
  protected readonly bucket: string

  protected readonly origin_: string
  protected readonly privateBucket_: string | null
  protected readonly privateUrlBase_: string

  constructor({ logger }: InjectedDependencies, options: MinioFileProviderOptions) {
    super()
    this.logger_ = logger
    const connection = connectionOf(options.endPoint)
    this.origin_ = connection.origin
    this.config_ = {
      endPoint: connection.host,
      accessKey: options.accessKey,
      secretKey: options.secretKey,
      bucket: options.bucket,
      region: options.region,
      publicUrl: options.publicUrl?.replace(/\/+$/, '') || undefined
    }

    // Use provided bucket or default
    this.bucket = this.config_.bucket || DEFAULT_BUCKET
    this.privateBucket_ = options.privateBucket?.trim() || null
    this.privateUrlBase_ = (options.privateUrlBase || '').replace(/\/+$/, '')
    this.logger_.info(
      `File storage initialized: bucket ${this.bucket} on ${this.config_.endPoint}${this.config_.publicUrl ? ` (public ${this.config_.publicUrl})` : ''}${this.privateBucket_ ? `, private bucket ${this.privateBucket_}` : ''}`
    )

    this.client = new Client({
      endPoint: this.config_.endPoint,
      port: connection.port,
      useSSL: connection.useSSL,
      accessKey: this.config_.accessKey,
      secretKey: this.config_.secretKey,
      ...(this.config_.region ? { region: this.config_.region } : {})
    })

    // Bucket a veřejnou politiku spravujeme jen u vlastního MinIO; R2 bucket
    // zakládá i zveřejňuje Cloudflare.
    if (!this.config_.publicUrl) {
      this.initializeBucket().catch(error => {
        this.logger_.error(`Failed to initialize MinIO bucket: ${error.message}`)
      })
    }
  }

  /**
   * Veřejná adresa souboru — přes vlastní doménu (R2), nebo bucket v cestě
   * (MinIO). Klíč se koduje po segmentech: doklady k objednávce leží ve
   * „složce" (`orders/<id>/…`) a lomítko v ní musí zůstat lomítkem.
   */
  protected urlFor(fileKey: string): string {
    const encoded = fileKey.split('/').map(encodeURIComponent).join('/')
    return this.config_.publicUrl
      ? `${this.config_.publicUrl}/${encoded}`
      : `${this.origin_}/${this.bucket}/${encoded}`
  }

  /** Veřejná adresa objektu pod daným klíčem (bez nahrávání). */
  publicUrlForKey(fileKey: string): string {
    return this.urlFor(fileKey)
  }

  /** `key` z modulu souborů → bucket a klíč objektu (soukromé nesou předponu). */
  protected locate(fileKey: string): { bucket: string; key: string } {
    if (fileKey.startsWith(PRIVATE_KEY_PREFIX) && this.privateBucket_) {
      return { bucket: this.privateBucket_, key: fileKey.slice(PRIVATE_KEY_PREFIX.length) }
    }
    return { bucket: this.bucket, key: fileKey }
  }

  /** Jde soubor do soukromého bucketu? Jen když je nastavený — jinak veřejně jako dřív. */
  protected isPrivate(options?: Access): boolean {
    return options?.access === 'private' && !!this.privateBucket_
  }

  protected bucketFor(options?: Access): string {
    return this.isPrivate(options) ? (this.privateBucket_ as string) : this.bucket
  }

  /** Adresa souboru pod klíčem: soukromý vede na backend, veřejný na doménu fotek. */
  urlForKey(fileKey: string, options?: Access): string {
    return this.isPrivate(options) ? privateFileUrl(this.privateUrlBase_, fileKey) : this.urlFor(fileKey)
  }

  /**
   * Existuje objekt pod klíčem? Doklady k objednávce (Potvrzení zakázky) se
   * nikdy nepřepisují — volající se napřed zeptá a jinou verzi uloží vedle.
   */
  async objectExistsAtKey(fileKey: string, options?: Access): Promise<boolean> {
    try {
      await this.client.statObject(this.bucketFor(options), fileKey)
      return true
    } catch (error) {
      const code = String((error as any)?.code ?? '')
      if (code === 'NotFound' || code === 'NoSuchKey' || (error as any)?.statusCode === 404) {
        return false
      }
      throw error
    }
  }

  /**
   * Nahrání na ZADANÝ klíč — bez slugu a ulid z `upload()`. Pro doklady, které
   * mají mít předvídatelnou a trvalou adresu (`orders/<order_id>/potvrzeni-
   * zakazky.pdf`). Veřejné čtení jako u ostatních souborů. Přepsání existujícího
   * objektu hlídá volající (`objectExistsAtKey`), tady se jen nahrává.
   */
  async putObjectAtKey(
    fileKey: string,
    bytes: Uint8Array,
    mimeType: string,
    options?: Access
  ): Promise<{ key: string; url: string }> {
    if (!fileKey || fileKey.startsWith('/') || fileKey.includes('..')) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, `Neplatný klíč souboru: ${fileKey}`)
    }
    const content = Buffer.from(bytes)
    const isPrivate = this.isPrivate(options)
    const bucket = this.bucketFor(options)
    try {
      await this.client.putObject(bucket, fileKey, content, content.length, {
        'Content-Type': mimeType,
        ...(this.config_.publicUrl || isPrivate ? {} : { 'x-amz-acl': 'public-read' })
      })
      this.logger_.info(`Successfully uploaded file ${fileKey} to bucket ${bucket}`)
      // Klíč pevné cesty drží volající (a příště ho zase pošle s `access`).
      return { key: fileKey, url: this.urlForKey(fileKey, options) }
    } catch (error) {
      this.logger_.error(`Failed to upload file ${fileKey}: ${error.message}`)
      throw new MedusaError(
        MedusaError.Types.UNEXPECTED_STATE,
        `Failed to upload file: ${error.message}`
      )
    }
  }

  static validateOptions(options: Record<string, any>) {
    const requiredFields = [
      'endPoint',
      'accessKey',
      'secretKey'
    ]

    requiredFields.forEach((field) => {
      if (!options[field]) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `${field} is required in the provider's options`
        )
      }
    })
  }

  private async initializeBucket(): Promise<void> {
    try {
      // Check if bucket exists
      const bucketExists = await this.client.bucketExists(this.bucket)
      
      if (!bucketExists) {
        // Create the bucket
        await this.client.makeBucket(this.bucket)
        this.logger_.info(`Created bucket: ${this.bucket}`)

        // Set bucket policy to allow public read access
        const policy = {
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'PublicRead',
              Effect: 'Allow',
              Principal: '*',
              Action: ['s3:GetObject'],
              Resource: [`arn:aws:s3:::${this.bucket}/*`]
            }
          ]
        }

        await this.client.setBucketPolicy(this.bucket, JSON.stringify(policy))
        this.logger_.info(`Set public read policy for bucket: ${this.bucket}`)
      } else {
        this.logger_.info(`Using existing bucket: ${this.bucket}`)
        
        // Verify/update policy on existing bucket
        try {
          const policy = {
            Version: '2012-10-17',
            Statement: [
              {
                Sid: 'PublicRead',
                Effect: 'Allow',
                Principal: '*',
                Action: ['s3:GetObject'],
                Resource: [`arn:aws:s3:::${this.bucket}/*`]
              }
            ]
          }
          await this.client.setBucketPolicy(this.bucket, JSON.stringify(policy))
          this.logger_.info(`Updated public read policy for existing bucket: ${this.bucket}`)
        } catch (policyError) {
          this.logger_.warn(`Failed to update policy for existing bucket: ${policyError.message}`)
        }
      }
    } catch (error) {
      this.logger_.error(`Error initializing bucket: ${error.message}`)
      throw error
    }
  }

  async upload(
    file: ProviderUploadFileDTO
  ): Promise<ProviderFileResultDTO> {
    if (!file) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        'No file provided'
      )
    }

    if (!file.filename) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        'No filename provided'
      )
    }

    try {
      const originalName = repairMojibake(file.filename)
      const parsedFilename = path.parse(originalName)
      /*
       * The object key is built from a slug, not from the name as typed. Two
       * things went wrong when it was not: Medusa's upload route decodes the
       * multipart filename as latin1, so „dárkový poukaz.jpg" reached us as
       * „dÃ¡rkovÃ½ poukaz.jpg" and that mojibake became the key; and the spaces
       * survived into the URL we hand back, which then has to be percent-encoded
       * by every consumer to work at all. Both were visible on the collection
       * photos uploaded in admin Rozdělení. `repairMojibake` above undoes the
       * latin1 misread first, so the slug comes out of the real Czech name.
       */
      const fileKey = `${slugifyFilename(parsedFilename.name)}-${ulid()}${parsedFilename.ext.toLowerCase()}`
      /*
       * Medusa's own /admin/uploads route hands `content` over base64-encoded —
       * decoding it as 'binary' (latin1) stored the base64 TEXT verbatim, which
       * is why every admin-uploaded image served as ASCII instead of JPEG.
       * Internal callers (made-to-order media, iDoklad PDFs) follow the same
       * contract and encode to base64 before calling createFiles.
       */
      const content = Buffer.from(file.content, 'base64')
      const isPrivate = this.isPrivate(file)
      const bucket = this.bucketFor(file)

      await this.client.putObject(
        bucket,
        fileKey,
        content,
        content.length,
        {
          'Content-Type': file.mimeType,
          // S3 signs metadata headers as ASCII — a Czech filename („růže.jpg")
          // made every such upload fail with a signature mismatch.
          'x-amz-meta-original-filename': toAscii(originalName),
          // R2 ACL po souborech nezná — veřejné je vše přes vlastní doménu.
          ...(this.config_.publicUrl || isPrivate ? {} : { 'x-amz-acl': 'public-read' })
        }
      )

      // The key is already URL-safe, but encoding it keeps the promise
      // explicit: what we return is a URL that can be used as-is.
      const url = this.urlForKey(fileKey, file)

      this.logger_.info(`Successfully uploaded file ${fileKey} to bucket ${bucket}`)

      return {
        url,
        // Soukromý klíč nese předponu — `delete` podle ní pozná bucket.
        key: isPrivate ? `${PRIVATE_KEY_PREFIX}${fileKey}` : fileKey
      }
    } catch (error) {
      this.logger_.error(`Failed to upload file: ${error.message}`)
      throw new MedusaError(
        MedusaError.Types.UNEXPECTED_STATE,
        `Failed to upload file: ${error.message}`
      )
    }
  }

  /**
   * Medusa 2.18 volá `delete` s POLEM (`fileModuleService.deleteFiles(ids)` →
   * `[{ fileKey }]`), starší kód s jedním objektem — bereme obojí. Dřív se tu
   * četlo jen `fileData.fileKey`, u pole tedy nic, a každé mazání přes modul
   * souborů skončilo 400 „No file key provided" a soubor v bucketu zůstal.
   */
  async delete(
    fileData: ProviderDeleteFileDTO | ProviderDeleteFileDTO[]
  ): Promise<void> {
    const files = Array.isArray(fileData) ? fileData : [fileData]
    if (files.some((file) => !file?.fileKey)) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        'No file key provided'
      )
    }

    for (const { fileKey } of files) {
      const { bucket, key } = this.locate(fileKey)
      try {
        await this.client.removeObject(bucket, key)
        this.logger_.info(`Successfully deleted file ${key} from bucket ${bucket}`)
      } catch (error) {
        // Log error but don't throw if file doesn't exist
        this.logger_.warn(`Failed to delete file ${fileKey}: ${error.message}`)
      }
    }
  }

  async getPresignedDownloadUrl(
    fileData: ProviderGetFileDTO
  ): Promise<string> {
    if (!fileData?.fileKey) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        'No file key provided'
      )
    }

    try {
      const { bucket, key } = this.locate(fileData.fileKey)
      const url = await this.client.presignedGetObject(
        bucket,
        key,
        24 * 60 * 60 // URL expires in 24 hours
      )
      this.logger_.info(`Generated presigned URL for file ${fileData.fileKey}`)
      return url
    } catch (error) {
      this.logger_.error(`Failed to generate presigned URL: ${error.message}`)
      throw new MedusaError(
        MedusaError.Types.UNEXPECTED_STATE,
        `Failed to generate presigned URL: ${error.message}`
      )
    }
  }
}

export default MinioFileProviderService

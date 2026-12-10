import AdminJS from 'adminjs';
import AdminJSFastify from '@adminjs/fastify';
import * as AdminJSMongoose from '@adminjs/mongoose';

import  User  from '../models/user.js';
import  Admin  from '../models/admin.js';
import  Lab  from '../models/lab.js';
import  Test  from '../models/test.js';
import  Booking  from '../models/booking.js';
import Lead from '../models/lead.js';
import HealthPackage from '../models/healthPackage.js';
import Subscription from '../models/subscription.js';
import LabAssistant from '../models/labAssistant.js';
import Report from '../models/report.js';
import BlogPost from '../models/blogPost.js';
import { blogAdminOptions } from '../services/blogPublishing.js';

import PlatformSettings from '../models/platformSettings.js';
import Statement from '../models/statement.js';
import LedgerEntry from '../models/ledgerEntry.js';
import LabChangeLog from '../models/labChangeLog.js';
import DuesOverview, { ensureDuesOverviewView } from '../models/duesOverview.js';
import {
  labOptions, bookingOptions, statementOptions, platformSettingsOptions, ledgerEntryOptions, labChangeLogOptions, duesOverviewOptions,
} from './adminFinanceResources.js';
import { adminComponentLoader, registerLabDocumentRoute } from './adminLabReview.js';

import { authenticate, COOKIE_PASSWORD, createSessionStore } from './config.js';
import { dark, light } from '@adminjs/themes';

AdminJS.registerAdapter(AdminJSMongoose);

// Booking references these models. AdminJS throws when a list populates a reference to an
// unregistered resource, so they are registered read-only.
const READ_ONLY = { isAccessible: false, isVisible: false };
const relatedOptions = {
  navigation: { name: 'Related records', icon: 'Link' },
  actions: { new: READ_ONLY, edit: READ_ONLY, delete: READ_ONLY, bulkDelete: READ_ONLY },
};

export const admin = new AdminJS({
  componentLoader: adminComponentLoader,
  locale: {
    language: 'en',
    translations: { en: { actions: { reviewOnboarding: 'Review onboarding' } } },
  },
  resources: [
    { resource: BlogPost, options: blogAdminOptions },
    {
      resource: User,
      options: {
        listProperties: ['name', 'email', 'role'],
        filterProperties: ['name', 'email', 'role'],
      }
    },
    {
      resource: Admin,
      options: {
        listProperties: ['email', 'role'],
        filterProperties: ['email', 'role'],
      }
    },
    { resource: Lab, options: labOptions() },
    { resource: PlatformSettings, options: platformSettingsOptions },
    { resource: Statement, options: statementOptions() },
    { resource: LedgerEntry, options: ledgerEntryOptions },
    { resource: DuesOverview, options: duesOverviewOptions },
    { resource: LabChangeLog, options: labChangeLogOptions },
    {
      resource: Test,
      options: {
        listProperties: ['name', 'lab', 'price', 'isActive'],
      }
    },
    { resource: Booking, options: bookingOptions() },
    ...[HealthPackage, Subscription, LabAssistant, Report].map((resource) => ({ resource, options: relatedOptions })),
    {
      resource: Lead,
      options: {
        listProperties: ['type', 'name', 'labName', 'phone', 'status', 'source', 'createdAt'],
        filterProperties: ['type', 'status'],
        editProperties: ['status'],
        actions: {
          new: { isAccessible: false },
          delete: { isAccessible: false },
          bulkDelete: { isAccessible: false },
          edit: {
            before: (request) => request.method === 'post'
              ? { ...request, payload: { status: request.payload?.status } }
              : request,
          },
        },
      },
    },
  ],
  branding: {
    companyName: "Lab Admin Panel",
    withMadeWithLove: false,
    favicon: "https://res.cloudinary.com/dhyg6igyw/image/upload/v1726832269/mv6kfnszzjmggoyfyjd9.ico",
    logo: "https://res.cloudinary.com/dhyg6igyw/image/upload/v1726832374/xurkrptjzcegfflohmlj.png"
  },
  defaultTheme: dark.id,
  availableThemes: [dark, light],
  rootPath: '/admin'
});

export const buildAdminRouter= async(app)=>{
  if ((process.env.NODE_ENV || 'development') === 'development') {
    await admin.watch();
  }
  const store = createSessionStore();
  // The session store holds its own MongoClient; close it with the app so shutdown completes.
  app.addHook('onClose', async () => { await store?.client?.close(); });
  try {
    await ensureDuesOverviewView();
  } catch (error) {
    console.log("Dues overview view could not be created:", error?.message || error);
  }
  try {
    await AdminJSFastify.buildAuthenticatedRouter(
      admin,
      {
           authenticate,
           cookiePassword:COOKIE_PASSWORD,
           cookieName:"adminjs"
      },
      app,
      {
          store:store || undefined,
          saveUnintialized:true,
          secret:COOKIE_PASSWORD,
          cookie:{
            httpOnly:true,
            secure:process.env.NODE_ENV === "production",
            sameSite:"lax", // host-only cookie: deliberately no `domain`
          }
      }
    )
    registerLabDocumentRoute(app, admin);
  } catch (error) {
    console.log("AdminJS router initialization skipped due to error:", error?.message || error);
  }
}

export default { admin };
